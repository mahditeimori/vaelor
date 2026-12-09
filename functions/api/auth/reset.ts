/**
 * POST /api/auth/reset — consume a single-use reset token.
 */
import type { Env, Handler } from './_lib';
import {
  bumpSessionVersion,
  fail,
  failRateLimited,
  getUser,
  hashPassword,
  json,
  passwordProblem,
  rateLimit,
  readJson,
  requestIp,
  sameOriginError,
  sha256Hex,
} from './_lib';

interface Body {
  token?: string;
  password?: string;
}

const RESET_TTL_MS = 30 * 60_000;
const USED_TTL_SECONDS = 60 * 60;

/**
 * A corrupted or hand-edited KV value must read as "invalid token", not as an
 * unhandled exception. KV parses JSON eagerly, so the read itself can throw.
 */
async function readTokenRecord(
  env: Env,
  key: string,
): Promise<{ email?: string; at?: number } | null> {
  try {
    return await env.AUTH.get<{ email?: string; at?: number }>(key, 'json');
  } catch {
    return null;
  }
}

export const onRequestPost: Handler = async ({ request, env }) => {
  const originError = sameOriginError(request, env);
  if (originError) return fail(403, originError);

  const ip = requestIp(request);
  const ipLimit = await rateLimit(env, `reset-ip:${ip}`, 10, 3600);
  if (ipLimit.limited) {
    return failRateLimited(ipLimit.retryAfter, 'Too many reset attempts. Try again later.');
  }

  const body = await readJson<Body>(request);
  if (!body?.token) return fail(400, 'token_missing', 'This reset link is incomplete.');
  if (body.token.length < 16 || body.token.length > 512) {
    return fail(400, 'token_invalid', 'This reset link has expired or was already used.');
  }

  const password = body.password ?? '';
  const weak = passwordProblem(password);
  if (weak) return fail(400, 'password_weak', weak);

  const tokenHash = await sha256Hex(body.token);
  const tokenKey = `rst:${tokenHash}`;
  const usedKey = `reset:${tokenHash}`;
  if (await env.AUTH.get(usedKey)) {
    return fail(400, 'token_invalid', 'This reset link has expired or was already used.');
  }

  const record = await readTokenRecord(env, tokenKey);
  if (!record || typeof record.at !== 'number' || Date.now() - record.at > RESET_TTL_MS) {
    return fail(400, 'token_invalid', 'This reset link has expired or was already used.');
  }
  const tokenLimit = await rateLimit(env, `reset-token:${tokenKey}`, 4, 300);
  if (tokenLimit.limited) {
    return failRateLimited(tokenLimit.retryAfter, 'Too many reset attempts. Try again later.');
  }

  const { email } = record;
  const user = email ? await getUser(env, email) : null;
  if (!user) return fail(400, 'token_invalid', 'This reset link has expired or was already used.');

  user.pw = await hashPassword(password);
  // A reset is a recovery action: every existing session must die.
  await bumpSessionVersion(env, user);
  await env.AUTH.delete(tokenKey);
  await env.AUTH.put(usedKey, '1', { expirationTtl: USED_TTL_SECONDS });
  return json({ ok: true, message: 'Password updated. You can sign in now.' });
};
