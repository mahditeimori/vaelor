/**
 * Member dashboard: strategy-arrival notifications and Pine signal alerts.
 *
 * Everything rendered here is metadata or a signal ticket. Strategy source,
 * files and compiled rules are never requested from the browser.
 */

interface Notice {
  id: string;
  kind: 'strategy' | 'signal' | 'system';
  title: string;
  body: string;
  at: number;
  strategyId?: string;
}

interface PineSignal {
  id: string;
  strategyId: string;
  strategyName: string;
  symbol: string;
  side: 'buy' | 'sell';
  entry: number;
  sl: number;
  tp: number;
  note: string;
  createdAt: string;
  timeframe: string;
}

const SEEN_NOTICES_KEY = 'vaelor_seen_strategy_notices';
const SEEN_SIGNALS_KEY = 'vaelor_seen_pine_signals';
const POLL_MS = 30_000;

function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (c) =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;',
  );
}

function readSeen(key: string): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? '[]') as string[];
    return new Set(Array.isArray(raw) ? raw : []);
  } catch {
    return new Set();
  }
}

function writeSeen(key: string, ids: string[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(ids.slice(-200)));
  } catch {
    /* private browsing / storage disabled — pop-ups just repeat */
  }
}

function time(at: number | string): string {
  const date = typeof at === 'number' ? new Date(at) : new Date(at);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
}

function popUp(title: string, body: string, kind: 'strategy' | 'signal' = 'strategy'): void {
  const host = document.getElementById('md-toast');
  if (!host) return;
  const card = document.createElement('div');
  card.className = `md-toast md-toast-${kind}`;
  card.innerHTML = `
    <i class="fa-solid ${kind === 'signal' ? 'fa-bell' : 'fa-sitemap'}" aria-hidden="true"></i>
    <div><b>${esc(title)}</b><span>${esc(body)}</span></div>
    <button type="button" aria-label="Dismiss notification"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>`;
  card.querySelector('button')?.addEventListener('click', () => card.remove());
  host.appendChild(card);
  window.setTimeout(() => {
    card.style.opacity = '0';
    window.setTimeout(() => card.remove(), 250);
  }, 8000);
}

function renderNotices(items: Notice[]): void {
  const host = document.getElementById('md-notifications');
  if (!host) return;
  if (!items.length) {
    host.innerHTML = '<p class="md-notice-empty">No strategy notifications yet. Owner publications appear here.</p>';
    return;
  }
  host.innerHTML = items
    .slice(0, 12)
    .map(
      (n) => `
        <article class="md-notice md-notice-${esc(n.kind)}">
          <span class="md-notice-kind">${esc(n.kind)}</span>
          <div>
            <b>${esc(n.title)}</b>
            <p>${esc(n.body)}</p>
            <span class="md-notice-time">${esc(time(n.at))}</span>
          </div>
        </article>`,
    )
    .join('');
}

function renderSignals(items: PineSignal[]): void {
  const host = document.getElementById('md-signals');
  if (host) host.textContent = String(items.length);
  const list = document.getElementById('md-pine-signals');
  if (!list) return;
  if (!items.length) {
    list.innerHTML = '<p class="md-notice-empty">No owner-rule signals on the last closed bar.</p>';
    return;
  }
  list.innerHTML = items
    .slice(0, 8)
    .map(
      (s) => `
        <article class="md-notice md-notice-signal">
          <span class="md-notice-kind">${esc(s.side.toUpperCase())}</span>
          <div>
            <b>${esc(s.strategyName)} · ${esc(s.symbol)}</b>
            <p>Entry ${esc(s.entry)} · Stop ${esc(s.sl)} · Target ${esc(s.tp)}</p>
            <span class="md-notice-time">${esc(time(s.createdAt))} · ${esc(s.timeframe)}</span>
          </div>
        </article>`,
    )
    .join('');
}

async function getJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { accept: 'application/json' },
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

async function sync(): Promise<void> {
  const [noticePayload, signalPayload] = await Promise.all([
    getJson<{ notifications?: Notice[]; serverTime?: number }>('/api/notifications'),
    getJson<{ signals?: PineSignal[] }>('/api/pine/signals'),
  ]);

  if (noticePayload?.notifications) {
    const notices = noticePayload.notifications;
    renderNotices(notices);
    const seen = readSeen(SEEN_NOTICES_KEY);
    const fresh = notices.filter((n) => n.id && !seen.has(n.id));
    if (fresh.length) {
      writeSeen(SEEN_NOTICES_KEY, [...seen, ...fresh.map((n) => n.id)]);
      for (const notice of fresh.slice(0, 3)) popUp(notice.title, notice.body, 'strategy');
    }
  }

  if (signalPayload?.signals) {
    const signals = signalPayload.signals;
    renderSignals(signals);
    const seen = readSeen(SEEN_SIGNALS_KEY);
    const fresh = signals.filter((s) => s.id && !seen.has(s.id));
    if (fresh.length) {
      writeSeen(SEEN_SIGNALS_KEY, [...seen, ...fresh.map((s) => s.id)]);
      for (const signal of fresh.slice(0, 2)) {
        popUp(
          `${signal.strategyName} · ${signal.side.toUpperCase()}`,
          `${signal.symbol} at ${signal.entry} — stop ${signal.sl}, target ${signal.tp}`,
          'signal',
        );
      }
    }
  }
}

export function mountMemberDashboard(): void {
  void sync();
  window.setInterval(() => void sync(), POLL_MS);
}
