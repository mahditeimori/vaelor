/**
 * Global middleware for the `/api` surface.
 *
 * It lives under `functions/api/` on purpose: a middleware at the root of
 * `functions/` also runs for every static asset request, which would consume
 * the free-plan Function quota on images, fonts and CSS. Static pages get
 * their headers from `public/_headers`; this file is defence-in-depth for the
 * dynamic surface only.
 *
 * Responsibilities:
 *   1. Assign a request id (Cloudflare's `cf-ray` when present) and echo it.
 *   2. Reject cross-site state changes before they reach a handler, including
 *      requests with no origin signal at all (curl, bots, server-side replays).
 *   3. Refuse oversized request bodies before a handler buffers them.
 *   4. Turn any unhandled exception into a stable JSON 500 with no internal
 *      detail on the wire, and log one structured line per request.
 *   5. Attach the security headers that are safe on a JSON response.
 */
import type { Env } from './auth/_lib';
import { PayloadTooLargeError, crossOriginWriteError } from './auth/_lib';

interface MiddlewareContext {
  request: Request;
  env: Env;
  params: Record<string, string | string[]>;
  data: { requestId?: string };
  next(): Promise<Response>;
  waitUntil(promise: Promise<unknown>): void;
}

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
/** Owner uploads allow 1 MiB of JSON; leave room for encoding overhead. */
const MAX_REQUEST_BYTES = 2_000_000;

function requestIdOf(request: Request): string {
  const ray = request.headers.get('cf-ray');
  if (ray && /^[A-Za-z0-9-]{6,64}$/.test(ray)) return ray;
  return crypto.randomUUID();
}

function securityHeaders(requestId: string): Headers {
  return new Headers({
    'x-request-id': requestId,
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'permissions-policy': 'accelerometer=(), camera=(), geolocation=(), microphone=(), payment=(), usb=()',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    // JSON is the only content type this API returns. Nothing needs to load.
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  });
}

function jsonError(status: number, error: string, requestId: string): Response {
  const headers = securityHeaders(requestId);
  headers.set('content-type', 'application/json; charset=utf-8');
  headers.set('cache-control', 'no-store');
  return new Response(JSON.stringify({ ok: false, error, requestId }), { status, headers });
}

export async function onRequest(context: MiddlewareContext): Promise<Response> {
  const started = Date.now();
  const { request, env } = context;
  const url = new URL(request.url);
  const requestId = requestIdOf(request);
  context.data.requestId = requestId;

  const finish = (response: Response): Response => {
    const headers = new Headers(response.headers);
    for (const [key, value] of securityHeaders(requestId)) {
      headers.set(key, value);
    }
    // Every API response is private or identity-specific; a handler must not
    // be able to opt into shared caching by accident.
    headers.set('cache-control', 'no-store');
    headers.set('x-response-time', `${Date.now() - started}ms`);
    console.log(
      JSON.stringify({
        level: 'info',
        msg: 'request',
        id: requestId,
        method: request.method,
        path: url.pathname,
        status: response.status,
        ms: Date.now() - started,
      }),
    );
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };

  try {
    // Browsers never need cross-origin access to this API. Answer preflight
    // without CORS headers so a cross-origin caller cannot read the response.
    if (request.method === 'OPTIONS') {
      const headers = securityHeaders(requestId);
      headers.set('allow', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
      return finish(new Response(null, { status: 204, headers }));
    }

    if (UNSAFE_METHODS.has(request.method)) {
      const originError = crossOriginWriteError(request, env);
      if (originError) {
        return finish(jsonError(403, originError, requestId));
      }

      const declared = Number(request.headers.get('content-length') ?? 0);
      if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) {
        return finish(jsonError(413, 'payload_too_large', requestId));
      }
    }

    const response = await context.next();
    return finish(response);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return finish(jsonError(413, 'payload_too_large', requestId));
    }
    const detail = error instanceof Error ? error.message : 'unknown error';
    // Keep the detail in the logs, never in the response body.
    console.error(
      JSON.stringify({
        level: 'error',
        msg: 'unhandled',
        id: requestId,
        method: request.method,
        path: url.pathname,
        detail: detail.slice(0, 300),
      }),
    );
    return finish(jsonError(500, 'internal_error', requestId));
  }
}
