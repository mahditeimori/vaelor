/**
 * GET /api/auth/oauth/:provider/callback
 *
 * Exchanges the authorization code, reads the verified email from the
 * provider, then creates or reuses the member and signs them in.
 *
 * Google: OpenID userinfo endpoint (the email is already verified by Google).
 * GitHub: /user plus /user/emails — /user.email can be null and may be a
 *         private, unverified address, so the verified primary one is used.
 */
import type { Env, Handler } from '../../_lib';
import {
  OAUTH_STATE_TTL,
  SESSION_TTL_REMEMBERED,
  SESSION_TTL_SECONDS,
  createSession,
  createUser,
  fetchWithTimeout,
  getUser,
  isSecureRequest,
  isEmail,
  linkProvider,
  memoryRateLimit,
  normaliseEmail,
  originOf,
  redirect,
  safeNext,
  sessionCookie,
  sessionIdFrom,
} from '../../_lib';

type Provider = 'google' | 'github';

interface StateRecord {
  provider?: Provider;
  remember?: boolean;
  next?: string;
}

interface Profile {
  email: string;
  name: string;
}

export const onRequestGet: Handler = async ({ request, env, params }) => {
  const provider = String(params.provider ?? '').toLowerCase() as Provider;
  const origin = originOf(request, env);
  const back = (code: string, detail?: string) =>
    redirect(
      `${origin}/login.html?error=${encodeURIComponent(code)}${detail ? `&detail=${encodeURIComponent(detail)}` : ''}`,
    );

  if (provider !== 'google' && provider !== 'github') return back('unknown_provider');

  const burst = memoryRateLimit(`oauth-callback:${request.headers.get('cf-connecting-ip') ?? 'unknown'}`, 30, 60);
  if (burst.limited) return back('rate_limited');

  const url = new URL(request.url);
  const code = url.searchParams.get('code')?.slice(0, 2048);
  const state = url.searchParams.get('state')?.slice(0, 512);

  const providerError = url.searchParams.get('error');
  if (providerError) {
    console.warn(`oauth.${provider} provider error:`, providerError, url.searchParams.get('error_description') ?? '');
    return back(providerError === 'access_denied' ? 'oauth_denied' : 'oauth_failed');
  }
  if (!code || !state) return back('oauth_incomplete');

  const stored = await env.AUTH.get<StateRecord & { at?: number }>(`oauth:${state}`, 'json');
  await env.AUTH.delete(`oauth:${state}`);
  if (!stored) return back('oauth_state');
  if (typeof stored.at === 'number' && Date.now() - stored.at > OAUTH_STATE_TTL * 1_000) {
    return back('oauth_state');
  }
  const record = stored;
  if (record.provider !== provider) return back('oauth_state');

  try {
    const profile =
      provider === 'google'
        ? await googleProfile(code, env, origin)
        : await githubProfile(code, env, origin);

    if (!profile || !isEmail(profile.email)) return back('oauth_email');

    const email = normaliseEmail(profile.email);
    let user = await getUser(env, email);
    if (user) {
      user = await linkProvider(env, user, provider);
    } else {
      user = await createUser(env, { email, name: profile.name, provider });
    }

    const ttl = record.remember ? SESSION_TTL_REMEMBERED : SESSION_TTL_SECONDS;
    // Session fixation: drop any session the browser held before sign-in.
    const previous = sessionIdFrom(request);
    if (previous) await env.AUTH.delete(`sid:${previous}`);
    const { id } = await createSession(env, user, provider, ttl);
    return redirect(`${origin}${safeNext(record.next ?? null)}`, sessionCookie(id, ttl, isSecureRequest(request)));
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 240) : 'unknown';
    console.error(`oauth.${provider}.callback failed:`, detail);
    const reason = detail.toLowerCase();
    if (
      reason.includes('invalid_client') ||
      reason.includes('unauthorized_client') ||
      reason.includes('redirect_uri_mismatch')
    ) {
      return back('oauth_config');
    }
    if (reason.includes('invalid_grant')) {
      return back('oauth_code');
    }
    return back('oauth_failed');
  }
};

function clientSecret(
  env: { GOOGLE_CLIENT_SECRET?: string; GITHUB_CLIENT_SECRET?: string },
  provider: Provider,
) {
  return (
    (provider === 'google' ? env.GOOGLE_CLIENT_SECRET : env.GITHUB_CLIENT_SECRET)?.trim() ?? ''
  );
}

function clientId(
  env: { GOOGLE_CLIENT_ID?: string; GITHUB_CLIENT_ID?: string },
  provider: Provider,
) {
  return (provider === 'google' ? env.GOOGLE_CLIENT_ID : env.GITHUB_CLIENT_ID)?.trim() ?? '';
}

async function exchangeCode(
  provider: Provider,
  code: string,
  env: Env,
  origin: string,
): Promise<string> {
  const tokenUrl =
    provider === 'google' ? 'https://oauth2.googleapis.com/token' : 'https://github.com/login/oauth/access_token';
  const body = new URLSearchParams({
    client_id: clientId(env, provider),
    client_secret: clientSecret(env, provider),
    code,
    grant_type: 'authorization_code',
    redirect_uri: `${origin}/api/auth/oauth/${provider}/callback`,
  });

  const response = await fetchWithTimeout(
    tokenUrl,
    {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': 'vaelor-auth',
      },
      body,
    },
    { timeoutMs: 8_000, retries: 0 },
  );

  const payload = (await response.json().catch(() => ({}))) as {
    access_token?: string;
    error?: string;
    error_description?: string;
  };
  if (!response.ok || !payload.access_token) {
    const reason = [payload.error, payload.error_description].filter(Boolean).join(': ');
    throw new Error(reason || `token_exchange_${response.status}`);
  }
  return payload.access_token;
}

async function googleProfile(
  code: string,
  env: Env,
  origin: string,
): Promise<Profile | null> {
  const accessToken = await exchangeCode('google', code, env, origin);
  const response = await fetchWithTimeout(
    'https://openidconnect.googleapis.com/v1/userinfo',
    { headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' } },
    { timeoutMs: 8_000, retries: 0 },
  );
  if (!response.ok) throw new Error(`userinfo_${response.status}`);
  const data = (await response.json()) as {
    email?: string;
    email_verified?: boolean;
    name?: string;
    given_name?: string;
  };
  if (!data.email || data.email_verified === false) return null;
  return { email: data.email, name: data.name ?? data.given_name ?? data.email.split('@')[0] ?? 'Member' };
}

async function githubProfile(
  code: string,
  env: Env,
  origin: string,
): Promise<Profile | null> {
  const accessToken = await exchangeCode('github', code, env, origin);
  const headers = {
    authorization: `Bearer ${accessToken}`,
    accept: 'application/vnd.github+json',
    'user-agent': 'vaelor-auth',
  };

  const userResponse = await fetchWithTimeout(
    'https://api.github.com/user',
    { headers },
    { timeoutMs: 8_000, retries: 0 },
  );
  if (!userResponse.ok) throw new Error(`github_user_${userResponse.status}`);
  const profile = (await userResponse.json()) as { login?: string; name?: string; email?: string };

  let email = profile.email ?? '';
  if (!email) {
    const emailResponse = await fetchWithTimeout(
      'https://api.github.com/user/emails',
      { headers },
      { timeoutMs: 8_000, retries: 0 },
    );
    if (emailResponse.ok) {
      const list = (await emailResponse.json()) as Array<{
        email?: string;
        primary?: boolean;
        verified?: boolean;
      }>;
      const preferred =
        list.find((entry) => entry.primary && entry.verified) ?? list.find((entry) => entry.verified);
      email = preferred?.email ?? '';
    }
  }

  if (!email) return null;
  return {
    email,
    name: profile.name ?? profile.login ?? email.split('@')[0] ?? 'Member',
  };
}

