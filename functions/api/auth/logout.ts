/**
 * POST /api/auth/logout — revoke the session record and clear the cookie.
 */
import type { Handler } from './_lib';
import {
  SESSION_TTL_REMEMBERED,
  SESSION_TTL_SECONDS,
  clearSessionCookie,
  fail,
  isSecureRequest,
  json,
  sameOriginError,
  sessionIdFrom,
} from './_lib';

export const onRequestPost: Handler = async ({ request, env }) => {
  const originError = sameOriginError(request, env);
  if (originError) return fail(403, originError);
  const id = sessionIdFrom(request);
  if (id) await env.AUTH.delete(`sid:${id}`);
  return json(
    { ok: true },
    { headers: { 'set-cookie': clearSessionCookie(isSecureRequest(request)) } },
  );
};
