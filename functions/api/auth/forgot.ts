/**
 * POST /api/auth/forgot — request a password-reset link.
 *
 * Always answers with the same shape so the endpoint cannot be used to
 * enumerate registered addresses. Delivery is real email via Resend when
 * RESEND_API_KEY is configured; otherwise the response says so instead of
 * pretending a message was sent.
 */
import type { Handler } from './_lib';
import {
  fail,
  failRateLimited,
  fetchWithTimeout,
  getUser,
  isEmail,
  json,
  normaliseEmail,
  originOf,
  randomToken,
  rateLimit,
  readJson,
  requestIp,
  sameOriginError,
  sha256Hex,
  verifyCaptcha,
} from './_lib';

interface Body {
  email?: string;
  captchaToken?: string;
}

const RESET_TTL = 60 * 30;

export const onRequestPost: Handler = async ({ request, env }) => {
  const ip = requestIp(request);
  const limit = await rateLimit(env, `forgot:${ip}`, 6, 3600);
  if (limit.limited) {
    return failRateLimited(limit.retryAfter, 'Too many reset requests. Try again later.');
  }
  const originError = sameOriginError(request, env);
  if (originError) return fail(403, originError);

  const body = await readJson<Body>(request);
  const captcha = await verifyCaptcha(request, env, body?.captchaToken);
  if (!captcha.ok) {
    console.warn('auth.forgot captcha rejected:', captcha.reason ?? 'unknown');
    return fail(400, 'captcha_failed', 'Complete the human verification and try again.');
  }

  const email = normaliseEmail(body?.email ?? '');
  const generic = { ok: true, delivery: env.RESEND_API_KEY ? 'email' : 'unavailable' };

  if (!isEmail(email)) return json(generic);

  const user = await getUser(env, email);
  if (!user) return json(generic);

  const emailHash = await sha256Hex(email);
  const perAddress = await rateLimit(env, `forgot-email:${emailHash}`, 3, 3600);
  if (perAddress.limited) return json(generic);

  const token = randomToken(24);
  const tokenHash = await sha256Hex(token);
  await env.AUTH.put(`rst:${tokenHash}`, JSON.stringify({ email, at: Date.now() }), {
    expirationTtl: RESET_TTL,
  });

  if (!env.RESEND_API_KEY) return json(generic);

  const link = `${originOf(request, env)}/login.html?reset=${encodeURIComponent(token)}`;
  const sent = await sendResetEmail(env, email, user.name, link);
  return json({ ...generic, delivery: sent ? 'email' : 'unavailable' });
};

async function sendResetEmail(
  env: { RESEND_API_KEY?: string; MAIL_FROM?: string },
  to: string,
  name: string,
  link: string,
): Promise<boolean> {
  try {
    const response = await fetchWithTimeout(
      'https://api.resend.com/emails',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.RESEND_API_KEY}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          from: env.MAIL_FROM ?? 'Vaelor Trading <no-reply@vaelor.pages.dev>',
          to: [to],
          subject: 'Reset your Vaelor Trading password',
          text: `Hello ${name.slice(0, 80)},\n\nUse this link within 30 minutes to choose a new password:\n${link}\n\nIf you did not request it, ignore this email.\n`,
        }),
      },
      { timeoutMs: 8_000, retries: 0 },
    );
    if (!response.ok) {
      console.warn('auth.forgot delivery rejected:', response.status);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}
