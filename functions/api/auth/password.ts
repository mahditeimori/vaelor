/**
 * POST /api/auth/password — change or set the password for the signed-in user.
 *
 * OAuth-only accounts have no password yet, so they may set one without
 * proving a current password. Accounts that already have one must prove it.
 */
import type { Handler } from './_lib';
import {
  SESSION_TTL_SECONDS,
  bumpSessionVersion,
  createSession,
  fail,
  failRateLimited,
  getSessionContext,
  hashPassword,
  isSecureRequest,
  json,
  passwordProblem,
  rateLimit,
  readJson,
  requestIp,
  sameOriginError,
  sessionCookie,
  verifyPassword,
} from './_lib';

interface Body {
  currentPassword?: string;
  newPassword?: string;
}

export const onRequestPost: Handler = async ({ request, env }) => {
  const context = await getSessionContext(request, env);
  if (!context) return fail(401, 'not_authenticated');
  const originError = sameOriginError(request, env);
  if (originError) return fail(403, originError);
  const accountLimit = await rateLimit(env, `password:${context.user.id}`, 6, 900);
  if (accountLimit.limited) {
    return failRateLimited(accountLimit.retryAfter, 'Too many password attempts. Try again in 15 minutes.');
  }
  const ip = requestIp(request);
  const ipLimit = await rateLimit(env, `password:${ip}`, 12, 3600);
  if (ipLimit.limited) {
    return failRateLimited(ipLimit.retryAfter, 'Too many password attempts from this network.');
  }

  const body = await readJson<Body>(request);
  if (!body) return fail(400, 'bad_request', 'Expected a JSON body.');

  const next = body.newPassword ?? '';
  const weak = passwordProblem(next);
  if (weak) return fail(400, 'password_weak', weak);

  if (context.user.pw) {
    const current = body.currentPassword ?? '';
    if (!current) return fail(400, 'password_missing', 'Enter your current password.');
    if (!(await verifyPassword(current, context.user.pw))) {
      return fail(403, 'password_wrong', 'Current password is incorrect.');
    }
  }

  context.user.pw = await hashPassword(next);
  // Rotate the session id: every session issued before this point dies, and
  // even a stolen copy of this browser's old cookie stops working.
  const expires = context.session.expiresAt;
  const remaining = expires
    ? Math.max(60, Math.ceil((expires - Date.now()) / 1000))
    : SESSION_TTL_SECONDS;
  await bumpSessionVersion(env, context.user);
  const { id } = await createSession(env, context.user, context.session.provider, remaining);
  return json(
    { ok: true, message: 'Password updated. Other sessions were signed out.' },
    { headers: { 'set-cookie': sessionCookie(id, remaining, isSecureRequest(request)) } },
  );
};
