/**
 * POST /api/auth/admin-password — owner-issued password reset.
 *
 * Needed when transactional email (Resend) is not configured: the owner signs
 * in normally, then sets a temporary password for a member who is locked out.
 * Only addresses listed in OWNER_EMAILS may call it, so a compromised member
 * session cannot take over another account.
 */
import type { Handler } from './_lib';
import {
  bumpSessionVersion,
  fail,
  failRateLimited,
  getSessionContext,
  getUser,
  hashPassword,
  isEmail,
  isOwnerEmail,
  json,
  normaliseEmail,
  passwordProblem,
  rateLimit,
  readJson,
  requestIp,
  sameOriginError,
} from './_lib';

interface Body {
  email?: string;
  password?: string;
}

export const onRequestPost: Handler = async ({ request, env }) => {
  const context = await getSessionContext(request, env);
  if (!context) return fail(401, 'not_authenticated');
  if (!isOwnerEmail(env, context.user.email)) {
    return fail(403, 'not_owner', 'Owner access required.');
  }
  const originError = sameOriginError(request, env);
  if (originError) return fail(403, originError);
  const ownerLimit = await rateLimit(env, `admin-password:${context.user.id}`, 5, 3600);
  if (ownerLimit.limited) {
    return failRateLimited(ownerLimit.retryAfter, 'Too many reset requests. Try again later.');
  }
  const ip = requestIp(request);
  const ipLimit = await rateLimit(env, `admin-password:${ip}`, 12, 3600);
  if (ipLimit.limited) {
    return failRateLimited(ipLimit.retryAfter, 'Too many reset requests from this network.');
  }

  const body = await readJson<Body>(request);
  const email = normaliseEmail(body?.email ?? '');
  const password = body?.password ?? '';
  if (!isEmail(email)) return fail(400, 'email_invalid', 'Enter a valid member email.');
  const weak = passwordProblem(password);
  if (weak) return fail(400, 'password_weak', weak);

  const user = await getUser(env, email);
  if (!user) return fail(404, 'user_not_found', 'No member with that email.');

  user.pw = await hashPassword(password);
  // The owner is locking the member out of every existing device.
  await bumpSessionVersion(env, user);
  return json({ ok: true, message: `Password reset for ${user.email}. Existing sessions were signed out.` });
};
