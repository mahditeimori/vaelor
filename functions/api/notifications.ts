/**
 * GET  /api/notifications — signed-in members get strategy/system notices
 *      visible to their tier. `?since=<timestamp>` returns only newer items.
 * POST /api/notifications — owner-only broadcast (also called internally when
 *      a strategy is published). No strategy source or rule is ever stored here.
 */
import type { Env, Handler } from './auth/_lib';
import {
  fail,
  getSessionContext,
  isOwnerEmail,
  json,
  readJson,
  requestIp,
  sameOriginError,
  tooManyAttempts,
} from './auth/_lib';

export const NOTIFICATIONS_KV_KEY = 'notifications:feed';
const MAX_ITEMS = 200;
const TIER_VALUES = ['free', 'operator', 'desk'];

export interface NotificationItem {
  id: string;
  kind: 'strategy' | 'signal' | 'system';
  title: string;
  body: string;
  at: number;
  visibleTiers: string[];
  strategyId?: string;
}

async function readFeed(env: Env): Promise<NotificationItem[]> {
  const raw = await env.AUTH.get<NotificationItem[]>(NOTIFICATIONS_KV_KEY, 'json');
  if (!Array.isArray(raw)) return [];
  return raw.filter((n): n is NotificationItem => Boolean(n) && typeof n?.id === 'string');
}

/** Internal helper: append a notice. Never include private strategy data. */
export async function appendNotification(
  env: Env,
  input: Omit<NotificationItem, 'id' | 'at'> & { at?: number },
): Promise<NotificationItem> {
  const item: NotificationItem = {
    id: crypto.randomUUID(),
    kind: input.kind,
    title: input.title,
    body: input.body,
    at: input.at ?? Date.now(),
    visibleTiers: Array.isArray(input.visibleTiers)
      ? input.visibleTiers.filter((t): t is string => TIER_VALUES.includes(String(t)))
      : [],
    ...(input.strategyId ? { strategyId: input.strategyId } : {}),
  };
  const next = [item, ...(await readFeed(env))].slice(0, MAX_ITEMS);
  await env.AUTH.put(NOTIFICATIONS_KV_KEY, JSON.stringify(next));
  return item;
}

export const onRequestGet: Handler = async ({ request, env }) => {
  const context = await getSessionContext(request, env);
  if (!context) return fail(401, 'not_authenticated');

  const url = new URL(request.url);
  const sinceRaw = Number(url.searchParams.get('since') ?? 0);
  const since = Number.isFinite(sinceRaw) ? sinceRaw : 0;
  const tier = context.subscription.tier;
  const all = await readFeed(env);
  const visible = all.filter((n) => {
    const tiers = Array.isArray(n.visibleTiers) ? n.visibleTiers : [];
    return (tiers.length === 0 || tiers.includes(tier)) && (since === 0 || n.at > since);
  });
  return json({ ok: true, tier, notifications: visible, serverTime: Date.now() });
};

interface PostBody {
  notification?: Partial<NotificationItem>;
}

export const onRequestPost: Handler = async ({ request, env }) => {
  const context = await getSessionContext(request, env);
  if (!context) return fail(401, 'not_authenticated');
  if (!isOwnerEmail(env, context.user.email)) return fail(403, 'not_owner', 'Owner access required.');
  const originError = sameOriginError(request, env);
  if (originError) return fail(403, originError);
  if (await tooManyAttempts(env, `owner-notif:${context.user.id}`, 30, 3600)) {
    return fail(429, 'rate_limited', 'Too many notices. Try again later.');
  }
  if (await tooManyAttempts(env, `owner-notif:${requestIp(request)}`, 120, 3600)) {
    return fail(429, 'rate_limited', 'Too many notices from this network.');
  }

  const body = await readJson<PostBody>(request);
  const input = body?.notification;
  if (!input || typeof input !== 'object') return fail(400, 'notification_missing');
  const kind = input.kind === 'strategy' || input.kind === 'signal' ? input.kind : 'system';
  const title = String(input.title ?? '').trim().slice(0, 160);
  const noticeBody = String(input.body ?? '').trim().slice(0, 500);
  if (!title) return fail(400, 'title_invalid', 'Give the notice a title.');

  const item = await appendNotification(env, {
    kind,
    title,
    body: noticeBody,
    visibleTiers: Array.isArray(input.visibleTiers) ? input.visibleTiers : [],
    ...(input.strategyId ? { strategyId: String(input.strategyId).slice(0, 48) } : {}),
  });
  return json({ ok: true, notification: item });
};
