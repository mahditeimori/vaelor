/**
 * GET /api/mt5/kill-state — read the per-member MT5-connection kill switch
 * (the record written by POST /api/mt5/kill).
 */
import type { Handler } from '../auth/_lib';
import {
  fail,
  failRateLimited,
  getSessionContext,
  json,
  memoryRateLimit,
  sameOriginError,
} from '../auth/_lib';

interface KillStateRecord {
  enabled?: boolean;
}

export const onRequestGet: Handler = async ({ request, env }) => {
  const context = await getSessionContext(request, env);
  if (!context) return fail(401, 'not_authenticated');
  const originError = sameOriginError(request, env);
  if (originError) return fail(403, originError);
  const limit = memoryRateLimit(`mt5-kill-state:${context.user.id}`, 120, 60);
  if (limit.limited) {
    return failRateLimited(limit.retryAfter, 'Too many kill-state checks. Try again shortly.');
  }
  const record = await env.AUTH.get<KillStateRecord>(`k:${context.user.id}`, 'json');
  return json({ ok: true, enabled: record?.enabled === true });
};
