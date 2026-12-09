/**
 * Shared auth helpers for the Cloudflare Pages Functions under /api/auth.
 *
 * Storage (KV binding `AUTH`):
 *   u:<email>        user record
 *   u:<userid>       (see idIndex) not used — lookup is by email only
 *   sid:<sessionId>  session record, TTL-bounded by KV itself
 *   oauth:<state>    short-lived OAuth state token
 *   rl:<key>         login attempt counters
 *   s:<userId>       subscription record (tier/status/expiry)
 *
 * Passwords are PBKDF2-SHA256, 100 000 iterations, 16-byte random salt. Only the
 * derived hash is stored. Sessions are opaque 32-byte tokens delivered in an
 * HttpOnly cookie, so no credential ever reaches client JavaScript.
 */

export interface KVLike {
  get(key: string): Promise<string | null>;
  get<T>(key: string, type: 'json'): Promise<T | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface Env {
  AUTH: KVLike;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** Cloudflare Turnstile. Both must be present for the human check to run. */
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  /** Optional override, e.g. https://vaelor.pages.dev */
  PUBLIC_ORIGIN?: string;
  /** Comma-separated emails allowed into /owner. */
  OWNER_EMAILS?: string;
  /** Optional transactional email (password resets). */
  RESEND_API_KEY?: string;
  MAIL_FROM?: string;
  /** Cloudflare Pages injects these at build time. */
  CF_PAGES_COMMIT_SHA?: string;
  CF_PAGES_BRANCH?: string;
  /** Optional override for the market-data worker origin. */
  MCP_WORKER_ORIGIN?: string;
}

export interface EventContext {
  request: Request;
  env: Env;
  params: Record<string, string | string[]>;
  /** Set by functions/api/_middleware.ts so handlers can join logs to a request. */
  data?: { requestId?: string };
  waitUntil(promise: Promise<unknown>): void;
}

export type Handler = (context: EventContext) => Promise<Response>;

export const SESSION_COOKIE = 'vaelor_session';
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;
export const SESSION_TTL_REMEMBERED = 60 * 60 * 24 * 180;
export const OAUTH_STATE_TTL = 600;
/** Cloudflare Workers caps WebCrypto PBKDF2 at 100 000 iterations. */
export const PBKDF2_ITERATIONS = 100000;

/* ------------------------------------------------------------------ */
/* HTTP helpers                                                        */
/* ------------------------------------------------------------------ */

export function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json; charset=utf-8');
  headers.set('cache-control', 'no-store');
  return new Response(JSON.stringify(data), { ...init, headers });
}

export function fail(
  status: number,
  error: string,
  detail?: string,
  headers?: HeadersInit,
): Response {
  // Never leak internal detail on a 5xx. Expected 4xx errors keep their
  // human-readable explanation so the UI can show it.
  const body = status >= 500 ? { ok: false, error } : { ok: false, error, detail };
  return json(body, { status, headers });
}

/** A 429 with the standard Retry-After header the checklist asks for. */
export function failRateLimited(
  retryAfterSeconds: number,
  detail = 'Too many requests. Try again shortly.',
): Response {
  const seconds = Math.max(1, Math.ceil(retryAfterSeconds));
  return fail(429, 'rate_limited', detail, {
    'retry-after': String(seconds),
    // Epoch seconds, matching the conventional x-rate-limit-reset semantics.
    'x-rate-limit-reset': String(Math.floor(Date.now() / 1000) + seconds),
  });
}

export function originOf(request: Request, env: Env): string {
  if (env.PUBLIC_ORIGIN) return env.PUBLIC_ORIGIN.replace(/\/+$/, '');
  const url = new URL(request.url);
  return `${url.protocol}//${url.host}`;
}

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) {
      return decodeURIComponent(part.slice(index + 1).trim());
    }
  }
  return null;
}

/** 32 random bytes, base64url encoded (43 characters). */
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{32,64}$/;

/**
 * A cookie is attacker-controlled input. Validate its shape before using it
 * to build a KV key, so an oversized or malformed value can never address
 * another key or consume storage quota.
 */
export function sessionIdFrom(request: Request): string | null {
  const id = readCookie(request, SESSION_COOKIE);
  return id && SESSION_ID_PATTERN.test(id) ? id : null;
}

export function sessionCookie(value: string, maxAge: number, secure: boolean): string {
  const bits = [
    `${SESSION_COOKIE}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (secure) bits.push('Secure');
  return bits.join('; ');
}

export function clearSessionCookie(secure: boolean): string {
  return sessionCookie('', 0, secure);
}

export function isSecureRequest(request: Request): boolean {
  return new URL(request.url).protocol === 'https:';
}

export const MAX_JSON_BYTES = 262_144;

/**
 * Thrown when a body exceeds the caller's ceiling. Middleware maps it to a
 * stable 413 before the handler can mistake an oversized body for malformed
 * JSON or, worse, partially process it.
 */
export class PayloadTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super('payload_too_large');
    this.name = 'PayloadTooLargeError';
  }
}

/**
 * Read a JSON body with an explicit size ceiling. Routes that accept a large
 * owner upload pass a larger cap; everything else stays small. The
 * Content-Length check rejects an oversized body before it is buffered.
 */
export async function readJson<T>(request: Request, maxBytes = MAX_JSON_BYTES): Promise<T | null> {
  try {
    const declared = Number(request.headers.get('content-length') ?? 0);
    if (Number.isFinite(declared) && declared > maxBytes) throw new PayloadTooLargeError(maxBytes);
    const text = await request.text();
    if (!text) return null;
    if (new TextEncoder().encode(text).length > maxBytes) throw new PayloadTooLargeError(maxBytes);
    return JSON.parse(text) as T;
  } catch (error) {
    if (error instanceof PayloadTooLargeError) throw error;
    return null;
  }
}

/** Require POST/PUT/DELETE state changes to originate from our own origin. */
export function sameOriginError(request: Request, env: Env): string | null {
  const expected = originOf(request, env);
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite === 'cross-site') return 'cross_site';
  const origin = request.headers.get('origin');
  const referer = request.headers.get('referer');
  if (origin) {
    try {
      const parsed = new URL(origin);
      return `${parsed.protocol}//${parsed.host}` !== expected ? 'origin_mismatch' : null;
    } catch {
      return 'origin_mismatch';
    }
  }
  if (referer) {
    try {
      const parsed = new URL(referer, expected);
      return parsed.origin !== expected ? 'referer_mismatch' : null;
    } catch {
      return 'referer_mismatch';
    }
  }
  return null;
}

/**
 * Stricter check used by the global middleware for every unsafe /api request.
 * A browser always sends Origin for fetch/form POSTs; a request with no origin
 * signal at all is not a normal same-site browser action, so it is rejected.
 */
export function crossOriginWriteError(request: Request, env: Env): string | null {
  const mismatch = sameOriginError(request, env);
  if (mismatch) return mismatch;
  if (request.headers.get('origin') || request.headers.get('referer')) return null;
  const fetchSite = request.headers.get('sec-fetch-site');
  // Only a true same-origin browser action may omit both Origin and Referer.
  // `same-site` would include sibling `*.pages.dev` projects.
  if (fetchSite === 'same-origin') return null;
  return 'origin_required';
}

/* ------------------------------------------------------------------ */
/* Turnstile (Cloudflare) human verification                           */
/* ------------------------------------------------------------------ */

export function captchaEnabled(env: Env): boolean {
  return Boolean(env.TURNSTILE_SITE_KEY?.trim() && env.TURNSTILE_SECRET_KEY?.trim());
}

export interface CaptchaResult {
  ok: boolean;
  /** False when the deployment has no Turnstile keys; callers then skip the check. */
  configured: boolean;
  reason?: string;
}

/**
 * Verify a Turnstile token server-side. The token is single-use and expires
 * after five minutes, so it is checked before any password work happens.
 * A deployment without keys keeps working (the rate limits still apply), which
 * allows local previews and staged rollouts without a captcha.
 */
export async function verifyCaptcha(
  request: Request,
  env: Env,
  token: string | undefined,
): Promise<CaptchaResult> {
  if (!captchaEnabled(env)) return { ok: true, configured: false };

  const response = (token ?? '').trim();
  if (!response) return { ok: false, configured: true, reason: 'missing' };
  if (response.length > 4096) return { ok: false, configured: true, reason: 'oversized' };

  const body = new URLSearchParams({
    secret: env.TURNSTILE_SECRET_KEY!.trim(),
    response,
  });
  const ip = request.headers.get('cf-connecting-ip');
  if (ip) body.set('remoteip', ip);

  try {
    const result = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(6000),
    });
    if (!result.ok) return { ok: false, configured: true, reason: `siteverify_${result.status}` };

    const data = (await result.json()) as {
      success?: boolean;
      action?: string;
      hostname?: string;
      'error-codes'?: string[];
    };

    if (data.success !== true) {
      return {
        ok: false,
        configured: true,
        reason: (data['error-codes'] ?? []).join(',') || 'rejected',
      };
    }
    if (data.action && data.action !== 'auth') {
      return { ok: false, configured: true, reason: 'action_mismatch' };
    }
    return { ok: true, configured: true };
  } catch (error) {
    return {
      ok: false,
      configured: true,
      reason: error instanceof Error ? error.message.slice(0, 80) : 'unreachable',
    };
  }
}

/* ------------------------------------------------------------------ */
/* Randomness / hashing                                                */
/* ------------------------------------------------------------------ */

export function randomToken(bytes = 32): string {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  let binary = '';
  for (const byte of buffer) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return toHex(digest);
}

export interface PasswordRecord {
  hash: string;
  salt: string;
  iterations: number;
}

async function derive(password: string, salt: Uint8Array, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: salt as unknown as BufferSource, iterations, hash: 'SHA-256' },
    key,
    256,
  );
  return toHex(bits);
}

export async function hashPassword(password: string): Promise<PasswordRecord> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const hash = await derive(password, salt, PBKDF2_ITERATIONS);
  let binary = '';
  for (const byte of salt) binary += String.fromCharCode(byte);
  return {
    hash,
    salt: btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
    iterations: PBKDF2_ITERATIONS,
  };
}

export function unchanged(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyPassword(password: string, record: PasswordRecord): Promise<boolean> {
  const normalised = record.salt.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normalised);
  const salt = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) salt[i] = binary.charCodeAt(i);
  const hash = await derive(password, salt, record.iterations || PBKDF2_ITERATIONS);
  return unchanged(hash, record.hash);
}

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

/** One policy for register, password change, reset and owner-issued resets. */
export function passwordProblem(password: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) {
    return `Use at least ${PASSWORD_MIN_LENGTH} characters.`;
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    return `Use no more than ${PASSWORD_MAX_LENGTH} characters.`;
  }
  if (/[\u0000-\u001f\u007f]/.test(password)) {
    return 'That password contains unsupported control characters.';
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* User records                                                        */
/* ------------------------------------------------------------------ */

export type Provider = 'password' | 'google' | 'github';

export interface UserRecord {
  id: string;
  email: string;
  username: string;
  name: string;
  providers: Provider[];
  pw?: PasswordRecord;
  createdAt: number;
  /**
   * Incremented when the password changes. Sessions carry the value they were
   * created with, so every older session stops working immediately.
   */
  sessionVersion?: number;
}

export interface SubscriptionRecord {
  tier: 'free' | 'operator' | 'desk';
  status: 'active' | 'trialing' | 'canceled';
  startedAt: number | null;
  expiresAt: number | null;
}

export interface SessionRecord {
  userId: string;
  email: string;
  provider: Provider;
  createdAt: number;
  expiresAt: number;
  /** Must match `UserRecord.sessionVersion`; older values are rejected. */
  version?: number;
}

export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

/** Keep the dashboard handle URL-safe and stable across providers. */
export function usernameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? 'member';
  const clean = local.toLowerCase().replace(/[^a-z0-9._-]/g, '').replace(/^[._-]+/, '');
  return clean.length >= 2 ? clean.slice(0, 32) : `member${Math.floor(Math.random() * 9000 + 1000)}`;
}

export async function getUser(env: Env, email: string): Promise<UserRecord | null> {
  return env.AUTH.get<UserRecord>(`u:${normaliseEmail(email)}`, 'json');
}

export async function putUser(env: Env, user: UserRecord): Promise<void> {
  await env.AUTH.put(`u:${normaliseEmail(user.email)}`, JSON.stringify(user));
}

/**
 * The login form accepts either an email address or a username. Usernames are
 * indexed in `un:<username>` -> email by `claimUsername`.
 */
export async function resolveEmail(env: Env, identifier: string): Promise<string | null> {
  const value = identifier.trim();
  if (!value) return null;
  if (value.includes('@')) {
    const email = normaliseEmail(value);
    return isEmail(email) ? email : null;
  }
  const mapped = await env.AUTH.get(`un:${value.toLowerCase()}`);
  return mapped ? normaliseEmail(mapped) : null;
}

export function isOwnerEmail(env: Env, email: string): boolean {
  const list = (env.OWNER_EMAILS ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  return list.includes(normaliseEmail(email));
}

export async function findAvailableUsername(env: Env, email: string): Promise<string> {
  const base = usernameFromEmail(email);
  const emailKey = normaliseEmail(email);
  let candidate = base;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const taken = await env.AUTH.get(`un:${candidate}`);
    if (!taken || taken === emailKey) return candidate;
    candidate = `${base}${attempt + 2}`.slice(0, 36);
  }
  return `${base}${Date.now().toString(36).slice(-4)}`;
}

export async function claimUsername(env: Env, username: string, email: string): Promise<void> {
  await env.AUTH.put(`un:${username.toLowerCase()}`, normaliseEmail(email));
}

export function normaliseUsername(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '')
    .replace(/^[._-]+/, '')
    .slice(0, 32);
}

export async function createUser(
  env: Env,
  input: { email: string; name: string; provider: Provider; password?: string; username?: string },
): Promise<UserRecord> {
  const email = normaliseEmail(input.email);
  let username: string;
  if (input.username) {
    const requested = normaliseUsername(input.username);
    if (requested.length < 3) throw new Error('username_invalid');
    const taken = await env.AUTH.get(`un:${requested}`);
    if (taken && taken !== email) throw new Error('username_taken');
    username = requested;
  } else {
    username = await findAvailableUsername(env, email);
  }
  const user: UserRecord = {
    id: randomToken(12),
    email,
    username,
    name: input.name.trim() || username,
    providers: [input.provider],
    createdAt: Date.now(),
  };
  if (input.password) user.pw = await hashPassword(input.password);
  await putUser(env, user);
  await claimUsername(env, username, email);
  return user;
}

/** Add a provider to an existing account the first time it is used to sign in. */
export async function linkProvider(env: Env, user: UserRecord, provider: Provider): Promise<UserRecord> {
  if (user.providers.includes(provider)) return user;
  user.providers = [...user.providers, provider];
  await putUser(env, user);
  return user;
}

export async function getSubscription(env: Env, userId: string): Promise<SubscriptionRecord> {
  const stored = await env.AUTH.get<Partial<SubscriptionRecord>>(`s:${userId}`, 'json');
  if (stored && typeof stored === 'object') {
    const sub = stored;
    return {
      tier: sub.tier === 'operator' || sub.tier === 'desk' ? sub.tier : 'free',
      status: sub.status === 'trialing' || sub.status === 'canceled' ? sub.status : 'active',
      startedAt: typeof sub.startedAt === 'number' ? sub.startedAt : null,
      expiresAt: typeof sub.expiresAt === 'number' ? sub.expiresAt : null,
    };
  }
  return { tier: 'free', status: 'active', startedAt: null, expiresAt: null };
}

/** The single writer for entitlements. Only owner-gated code may call it. */
export async function putSubscription(
  env: Env,
  userId: string,
  sub: SubscriptionRecord,
): Promise<void> {
  await env.AUTH.put(`s:${userId}`, JSON.stringify(sub));
}

/* ------------------------------------------------------------------ */
/* Sessions                                                            */
/* ------------------------------------------------------------------ */

export async function createSession(
  env: Env,
  user: UserRecord,
  provider: Provider,
  ttl: number,
): Promise<{ id: string; record: SessionRecord }> {
  const id = randomToken(32);
  const now = Date.now();
  const record: SessionRecord = {
    userId: user.id,
    email: user.email,
    provider,
    createdAt: now,
    expiresAt: now + ttl * 1000,
    version: user.sessionVersion ?? 0,
  };
  await env.AUTH.put(`sid:${id}`, JSON.stringify(record), { expirationTtl: ttl });
  return { id, record };
}

export interface SessionContext {
  id: string;
  session: SessionRecord;
  user: UserRecord;
  subscription: SubscriptionRecord;
}

export async function getSessionContext(request: Request, env: Env): Promise<SessionContext | null> {
  const id = sessionIdFrom(request);
  if (!id) return null;
  const record = await env.AUTH.get<SessionRecord>(`sid:${id}`, 'json');
  if (!record) return null;
  if (record.expiresAt && record.expiresAt < Date.now()) {
    await env.AUTH.delete(`sid:${id}`);
    return null;
  }
  const user = await getUser(env, record.email);
  if (!user) return null;
  // A password change increments the user's version. Every session issued
  // before that point is dead even if its KV record has not expired.
  if ((record.version ?? 0) !== (user.sessionVersion ?? 0)) {
    await env.AUTH.delete(`sid:${id}`);
    return null;
  }
  return { id, session: record, user, subscription: await getSubscription(env, user.id) };
}

/**
 * Invalidate every other session for this user. The caller can pass its own
 * session id to keep the current browser signed in.
 */
export async function bumpSessionVersion(
  env: Env,
  user: UserRecord,
  keep?: { id: string; record: SessionRecord },
): Promise<UserRecord> {
  const nextVersion = (user.sessionVersion ?? 0) + 1;
  user.sessionVersion = nextVersion;
  await putUser(env, user);
  if (keep) {
    const ttl = Math.max(1, Math.ceil((keep.record.expiresAt - Date.now()) / 1000));
    await env.AUTH.put(
      `sid:${keep.id}`,
      JSON.stringify({ ...keep.record, version: nextVersion }),
      { expirationTtl: ttl },
    );
  }
  return user;
}

/** Hand the client the same shape the dashboard already speaks. */
export function publicUser(user: UserRecord): Record<string, unknown> {
  return {
    username: user.username,
    email: user.email,
    name: user.name,
    firstName: user.name.split(' ')[0] ?? user.name,
    lastName: user.name.split(' ').slice(1).join(' '),
    provider: user.providers[0] ?? 'password',
    providers: user.providers,
  };
}

export function authPayload(
  env: Env,
  user: UserRecord,
  subscription: SubscriptionRecord,
): Record<string, unknown> {
  return {
    ok: true,
    user: publicUser(user),
    subscription,
    isOwner: isOwnerEmail(env, user.email),
  };
}

/** Cloudflare supplies the client address; fall back to a shared bucket. */
export function requestIp(request: Request): string {
  return (
    request.headers.get('cf-connecting-ip') ??
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
    'unknown'
  );
}

export function redirect(location: string, cookie?: string): Response {
  const headers = new Headers({ location });
  headers.set('cache-control', 'no-store');
  if (cookie) headers.set('set-cookie', cookie);
  return new Response(null, { status: 302, headers });
}

/** Only allow same-site relative paths as post-login destinations. */
export function safeNext(value: string | null): string {
  if (!value || value.length > 512) return '/member';
  try {
    // WHATWG URL normalises backslashes and protocol-relative forms, so an
    // origin comparison catches `//evil`, `/\evil` and absolute URLs alike.
    const base = 'https://vaelor.invalid';
    const parsed = new URL(value, base);
    if (parsed.origin !== base) return '/member';
    const next = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    return next.startsWith('/') ? next : '/member';
  } catch {
    return '/member';
  }
}

/* ------------------------------------------------------------------ */
/* Rate limiting (KV counters — best effort, per isolate-agnostic key) */
/* ------------------------------------------------------------------ */

export interface RateLimitState {
  limited: boolean;
  /** Seconds the caller should wait before the window resets. */
  retryAfter: number;
  remaining: number;
}

/**
 * Cloudflare KV has no atomic increment, so two concurrent requests can both
 * read the same count. This is a best-effort abuse brake, not an exact quota;
 * it is documented as such in the deployment runbook.
 */
export async function rateLimit(
  env: Env,
  key: string,
  limit: number,
  windowSeconds = 900,
): Promise<RateLimitState> {
  const bucket = `rl:${key}`;
  const raw = await env.AUTH.get(bucket);
  const count = raw ? parseInt(raw, 10) || 0 : 0;
  if (count >= limit) {
    return { limited: true, retryAfter: windowSeconds, remaining: 0 };
  }
  await env.AUTH.put(bucket, String(count + 1), { expirationTtl: windowSeconds });
  return { limited: false, retryAfter: 0, remaining: Math.max(0, limit - count - 1) };
}

/** Read the current counter without consuming budget (used before password work). */
export async function peekRateLimit(
  env: Env,
  key: string,
  limit: number,
  windowSeconds = 900,
): Promise<RateLimitState> {
  const raw = await env.AUTH.get(`rl:${key}`);
  const count = raw ? parseInt(raw, 10) || 0 : 0;
  if (count >= limit) return { limited: true, retryAfter: windowSeconds, remaining: 0 };
  return { limited: false, retryAfter: 0, remaining: Math.max(0, limit - count) };
}

/** Record one failed attempt without changing the existing window length. */
export async function hitRateLimit(env: Env, key: string, windowSeconds = 900): Promise<void> {
  const bucket = `rl:${key}`;
  const raw = await env.AUTH.get(bucket);
  const count = raw ? parseInt(raw, 10) || 0 : 0;
  await env.AUTH.put(bucket, String(count + 1), { expirationTtl: windowSeconds });
}

/** Backwards-compatible boolean wrapper for older call sites. */
export async function tooManyAttempts(env: Env, key: string, limit: number, windowSeconds = 900): Promise<boolean> {
  return (await rateLimit(env, key, limit, windowSeconds)).limited;
}

export async function clearAttempts(env: Env, key: string): Promise<void> {
  await env.AUTH.delete(`rl:${key}`);
}

const memoryBuckets = new Map<string, { count: number; resetAt: number }>();

/**
 * Per-isolate counter for high-volume routes. It costs no KV writes, which
 * matters on the free plan, but it is not shared between isolates. Use it as
 * a cheap CPU/abuse brake and keep KV counters for low-volume auth routes where
 * cross-isolate enforcement matters.
 */
export function memoryRateLimit(key: string, limit: number, windowSeconds: number): RateLimitState {
  const now = Date.now();
  const bucket = memoryBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    if (memoryBuckets.size > 4_000) {
      for (const [name, entry] of memoryBuckets) {
        if (entry.resetAt <= now) memoryBuckets.delete(name);
      }
      // Still full of live windows: drop oldest entries so a hostile key space
      // cannot grow the map without bound inside one isolate.
      while (memoryBuckets.size > 4_000) {
        const oldest = memoryBuckets.keys().next().value;
        if (oldest === undefined) break;
        memoryBuckets.delete(oldest);
      }
    }
    memoryBuckets.set(key, { count: 1, resetAt: now + windowSeconds * 1_000 });
    return { limited: false, retryAfter: 0, remaining: Math.max(0, limit - 1) };
  }
  if (bucket.count >= limit) {
    return { limited: true, retryAfter: Math.ceil((bucket.resetAt - now) / 1_000), remaining: 0 };
  }
  bucket.count += 1;
  return { limited: false, retryAfter: 0, remaining: Math.max(0, limit - bucket.count) };
}

/* ------------------------------------------------------------------ */
/* Outbound HTTP                                                       */
/* ------------------------------------------------------------------ */

export interface OutboundOptions {
  timeoutMs?: number;
  /** Only set this for idempotent requests (GET, PUT with an idempotency key). */
  retries?: number;
  retryStatuses?: number[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Exponential backoff with jitter, capped so a request never stalls long. */
function backoffMs(attempt: number): number {
  return Math.min(2_000, 250 * 2 ** attempt) + Math.floor(Math.random() * 200);
}

/**
 * fetch() with an AbortSignal timeout and optional bounded retries. An
 * unresponsive third party must not hold a Pages Function open indefinitely.
 */
export async function fetchWithTimeout(
  input: string | URL | Request,
  init: RequestInit = {},
  options: OutboundOptions = {},
): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? 8_000;
  const retries = Math.max(0, Math.min(options.retries ?? 0, 3));
  const retryStatuses = new Set(options.retryStatuses ?? [408, 425, 429, 500, 502, 503, 504]);
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const response = await fetch(input, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (attempt < retries && retryStatuses.has(response.status)) {
        await response.body?.cancel();
        await sleep(backoffMs(attempt));
        continue;
      }
      return response;
    } catch (error) {
      lastError = error;
      if (attempt === retries) break;
      await sleep(backoffMs(attempt));
    }
  }

  throw lastError instanceof Error ? lastError : new Error('fetch_failed');
}
