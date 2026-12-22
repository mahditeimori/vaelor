/**
 * Vaelor Command Bar — the home hero's signature control.
 *
 * One mount function wires three layers:
 *  1. A combobox search over the desk index (static SEARCH_INDEX + desk
 *     destinations), with full keyboard support and safe DOM rendering.
 *  2. A pointer-driven holographic sheen, capped 3D tilt and magnetic pull
 *     (fine pointers only, disabled for reduced motion).
 *  3. A five-day market pulse for XAU/USD, DXY and NQ fed by the chart worker.
 *     When the feed is unreachable, deterministic seeded series are shown and
 *     the status explicitly reads "Indicative · feed offline".
 */

import { SEARCH_INDEX, type SearchEntry } from './landing.ts';

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

interface CategorizedEntry extends SearchEntry {
  category: string;
  icon: string;
}

interface ChartBar {
  time?: number | string;
  open?: number;
  high?: number;
  low?: number;
  close: number;
  volume?: number;
}

interface ChartResponse {
  symbol?: string;
  interval?: string;
  bars?: ChartBar[];
}

type TickerId = 'gold' | 'dxy' | 'nasdaq_futures';
type FeedState = 'pending' | 'live' | 'indicative';

interface MarketTicker {
  id: TickerId;
  label: string;
  decimals: number;
  seed: number;
  baseline: number;
  drift: number;
  volatility: number;
  wave: number;
  phase: number;
}

interface TickerOutcome {
  id: TickerId;
  series: number[];
  last: number;
  change: number;
}

interface SparkPaths {
  line: string;
  area: string;
  lastX: number;
  lastY: number;
}

interface TickerDom {
  price: HTMLElement;
  change: HTMLElement;
  spark: SVGSVGElement | null;
  sparkLine: SVGPathElement | null;
  sparkArea: SVGPathElement | null;
  sparkDot: SVGCircleElement | null;
}

interface RequestGate {
  signal: AbortSignal;
  done: () => void;
}

/* ------------------------------------------------------------------ */
/* Constants / search index                                            */
/* ------------------------------------------------------------------ */

const FETCH_TIMEOUT_MS = 7000;
const REFRESH_MS = 60000;
const SPARK_WIDTH = 120;
const SPARK_HEIGHT = 32;

const EXTRA_ENTRIES: SearchEntry[] = [
  { label: 'The Trading Floor', href: '/floor', keys: 'floor map explore market structure space' },
  { label: 'Macro Dashboard', href: '/dashboard', keys: 'macro cftc cot open interest dashboard' },
  { label: 'Live Terminal', href: '/terminal', keys: 'terminal chart xauusd gold price futures' },
  { label: 'Execution Bridge', href: '/execution', keys: 'execution mt5 bridge orders risk positions' },
  { label: 'AI Desk', href: '/ai', keys: 'ai mcp api rest machine' },
  { label: 'News Wire', href: '/news', keys: 'news calendar events macro' },
  { label: 'Documentation', href: '/docs', keys: 'documentation docs index manual' },
  { label: 'Operating Overview', href: '/docs/01-overview', keys: 'overview operating manual spec' },
  { label: 'Market Structure', href: '/docs/05-market-structure', keys: 'market structure futures cot oi' },
  { label: 'Privacy', href: '/privacy', keys: 'privacy policy data legal' },
  { label: 'Terms', href: '/terms', keys: 'terms conditions legal agreement' },
];

const QUICK_HREFS: readonly string[] = ['/floor', '/dashboard', '/terminal', '/execution', '/ai', '/news'];

const TICKERS: readonly MarketTicker[] = [
  {
    id: 'gold',
    label: 'XAU/USD',
    decimals: 2,
    seed: 0x9e3779b1,
    baseline: 2340,
    drift: 0.012,
    volatility: 0.006,
    wave: 0.009,
    phase: 0.6,
  },
  {
    id: 'dxy',
    label: 'DXY',
    decimals: 2,
    seed: 0x85ebca6b,
    baseline: 104.8,
    drift: -0.003,
    volatility: 0.003,
    wave: 0.004,
    phase: 2.1,
  },
  {
    id: 'nasdaq_futures',
    label: 'NQ',
    decimals: 0,
    seed: 0xc2b2ae35,
    baseline: 18420,
    drift: 0.009,
    volatility: 0.008,
    wave: 0.012,
    phase: 4.2,
  },
];

function describeEntry(href: string): { category: string; icon: string } {
  if (href === '/') return { category: 'Home', icon: 'V' };
  if (href === '/floor') return { category: 'Space', icon: 'FL' };
  if (href === '/dashboard') return { category: 'Macro', icon: 'MD' };
  if (href === '/terminal') return { category: 'Terminal', icon: 'LT' };
  if (href === '/execution') return { category: 'Execution', icon: 'EX' };
  if (href === '/ai' || href.startsWith('/#ai')) return { category: 'AI', icon: 'AI' };
  if (href === '/news') return { category: 'Wire', icon: 'NW' };
  if (href === '/privacy' || href === '/terms') return { category: 'Legal', icon: 'LG' };
  if (href.startsWith('/docs')) return { category: 'Docs', icon: 'DC' };
  return { category: 'Desk', icon: 'VD' };
}

function buildSearchIndex(): { entries: CategorizedEntry[]; quick: CategorizedEntry[] } {
  const seen = new Set<string>();
  const entries: CategorizedEntry[] = [];
  for (const entry of [...EXTRA_ENTRIES, ...SEARCH_INDEX]) {
    if (seen.has(entry.href)) continue;
    seen.add(entry.href);
    entries.push({ ...entry, ...describeEntry(entry.href) });
  }
  const byHref = new Map(entries.map((entry) => [entry.href, entry]));
  const quick: CategorizedEntry[] = [];
  for (const href of QUICK_HREFS) {
    const entry = byHref.get(href);
    if (entry) quick.push(entry);
  }
  return { entries, quick: quick.length > 0 ? quick : entries.slice(0, 6) };
}

/* ------------------------------------------------------------------ */
/* Pure helpers: numbers, sparkline, synthetic market data             */
/* ------------------------------------------------------------------ */

function isTickerId(value: string | undefined): value is TickerId {
  return value === 'gold' || value === 'dxy' || value === 'nasdaq_futures';
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Stable seeded fallback: a smooth sine/trend with low-passed jitter, scaled so
 * the final point lands on the ticker's plausible baseline. Same every reload.
 */
function syntheticSeries(ticker: MarketTicker): number[] {
  const points = 36;
  const rand = mulberry32(ticker.seed);
  const raw: number[] = [];
  let noise = 0;
  for (let i = 0; i < points; i += 1) {
    const t = i / (points - 1);
    noise = noise * 0.62 + (rand() - 0.5) * ticker.volatility;
    // Integer cycle counts make the wave cancel at both endpoints, so the
    // five-day change is driven by the configured drift rather than phase luck.
    const wave =
      Math.sin(t * Math.PI * 2 + ticker.phase) * ticker.wave +
      Math.sin(t * Math.PI * 4 + ticker.phase * 1.7) * ticker.wave * 0.35;
    raw.push(ticker.drift * t + wave + noise);
  }
  const anchorRaw = raw[raw.length - 1] ?? 0;
  return raw.map((value) => ticker.baseline * (1 + value - anchorRaw));
}

function makeOutcome(id: TickerId, series: number[]): TickerOutcome {
  const first = series[0] ?? 0;
  const last = series[series.length - 1] ?? first;
  const change = first > 0 ? ((last - first) / first) * 100 : 0;
  return { id, series, last, change };
}

function formatPrice(value: number, decimals: number): string {
  if (!Number.isFinite(value)) return '—';
  return value.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function formatChangePercent(value: number): string {
  if (!Number.isFinite(value)) return '+0.00%';
  const rounded = Math.abs(value) < 0.005 ? 0 : value;
  return `${rounded < 0 ? '-' : '+'}${Math.abs(rounded).toFixed(2)}%`;
}

function buildSparkPaths(values: number[]): SparkPaths {
  const firstValue = values[0] ?? 0;
  const series = values.length >= 2 ? values : [firstValue, firstValue];
  let min = Infinity;
  let max = -Infinity;
  for (const value of series) {
    if (value < min) min = value;
    if (value > max) max = value;
  }
  const span = max - min || Math.max(Math.abs(max), 1) * 0.001;
  const padX = 2;
  const padY = 4;
  const innerW = SPARK_WIDTH - padX * 2;
  const innerH = SPARK_HEIGHT - padY * 2;

  const coords: Array<[number, number]> = series.map((value, index) => {
    const x = padX + (index / (series.length - 1)) * innerW;
    const y = padY + (1 - (value - min) / span) * innerH;
    return [x, y];
  });

  let line = '';
  coords.forEach(([x, y], index) => {
    line += `${index === 0 ? 'M' : 'L'}${x.toFixed(2)} ${y.toFixed(2)} `;
  });
  line = line.trim();
  const first = coords[0] ?? [padX, SPARK_HEIGHT - padY];
  const last = coords[coords.length - 1] ?? first;
  const area = `${line} L${last[0].toFixed(2)} ${SPARK_HEIGHT} L${first[0].toFixed(2)} ${SPARK_HEIGHT} Z`;
  return { line, area, lastX: last[0], lastY: last[1] };
}

/* ------------------------------------------------------------------ */
/* Market pulse: fetch gate, parsing, rendering                        */
/* ------------------------------------------------------------------ */

function createRequestGate(flight: AbortSignal, timeoutMs: number): RequestGate {
  const controller = new AbortController();
  const onFlightAbort = (): void => controller.abort();
  if (flight.aborted) controller.abort();
  else flight.addEventListener('abort', onFlightAbort, { once: true });

  let timer = 0;
  const hasNativeTimeout = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function';
  if (hasNativeTimeout) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    if (typeof AbortSignal.any === 'function') {
      return {
        signal: AbortSignal.any([controller.signal, timeoutSignal]),
        done: () => flight.removeEventListener('abort', onFlightAbort),
      };
    }
    timeoutSignal.addEventListener('abort', () => controller.abort(), { once: true });
  } else {
    timer = window.setTimeout(() => controller.abort(), timeoutMs);
  }

  return {
    signal: controller.signal,
    done: () => {
      flight.removeEventListener('abort', onFlightAbort);
      if (timer) window.clearTimeout(timer);
    },
  };
}

function extractCloses(payload: unknown): number[] {
  if (typeof payload !== 'object' || payload === null) throw new Error('Malformed chart payload');
  const { bars } = payload as ChartResponse;
  if (!Array.isArray(bars) || bars.length < 2) throw new Error('Insufficient chart bars');
  const closes: number[] = [];
  for (const bar of bars) {
    if (typeof bar !== 'object' || bar === null) throw new Error('Malformed chart bar');
    const close = (bar as ChartBar).close;
    if (typeof close !== 'number' || !Number.isFinite(close) || close <= 0) {
      throw new Error('Malformed chart close');
    }
    closes.push(close);
  }
  return closes;
}

async function fetchCloses(apiBase: string, id: TickerId, flight: AbortSignal): Promise<number[]> {
  const url = `${apiBase}/api/chart?id=${encodeURIComponent(id)}&range=5d&interval=1h&t=${Date.now()}`;
  const gate = createRequestGate(flight, FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, { cache: 'no-store', signal: gate.signal });
    if (!response.ok) throw new Error(`Chart request failed (${response.status})`);
    const payload: unknown = await response.json();
    return extractCloses(payload);
  } finally {
    gate.done();
  }
}

function mountPulse(root: HTMLElement): void {
  const apiBase = (root.dataset.api ?? '').trim().replace(/\/+$/, '');
  const statusText = root.querySelector<HTMLElement>('[data-cmd-status-text]');
  const tickerDom = new Map<TickerId, TickerDom>();

  root.querySelectorAll<HTMLElement>('[data-cmd-ticker]').forEach((element) => {
    const id = element.dataset.cmdTicker;
    if (!isTickerId(id)) return;
    const price = element.querySelector<HTMLElement>('[data-cmd-price]');
    const change = element.querySelector<HTMLElement>('[data-cmd-change]');
    if (!price || !change) return;
    tickerDom.set(id, {
      price,
      change,
      spark: element.querySelector<SVGSVGElement>('[data-cmd-spark]'),
      sparkLine: element.querySelector<SVGPathElement>('[data-cmd-spark-line]'),
      sparkArea: element.querySelector<SVGPathElement>('[data-cmd-spark-area]'),
      sparkDot: element.querySelector<SVGCircleElement>('[data-cmd-spark-dot]'),
    });
  });

  function setFeedState(state: FeedState): void {
    root.dataset.feed = state;
    if (!statusText) return;
    if (state === 'live') statusText.textContent = 'Live · 5D pulse';
    else if (state === 'indicative') statusText.textContent = 'Indicative · feed offline';
    else statusText.textContent = 'Syncing feed';
  }

  function applyTicker(ticker: MarketTicker, outcome: TickerOutcome): void {
    const dom = tickerDom.get(ticker.id);
    if (!dom) return;

    dom.price.textContent = formatPrice(outcome.last, ticker.decimals);
    dom.change.textContent = formatChangePercent(outcome.change);

    const flat = Math.abs(outcome.change) < 0.005;
    dom.change.classList.toggle('cmd-pos', !flat && outcome.change > 0);
    dom.change.classList.toggle('cmd-neg', !flat && outcome.change < 0);
    dom.change.classList.toggle('cmd-flat', flat);

    if (dom.spark && dom.sparkLine && dom.sparkArea && dom.sparkDot) {
      const paths = buildSparkPaths(outcome.series);
      dom.sparkLine.setAttribute('d', paths.line);
      dom.sparkArea.setAttribute('d', paths.area);
      dom.sparkDot.setAttribute('cx', paths.lastX.toFixed(2));
      dom.sparkDot.setAttribute('cy', paths.lastY.toFixed(2));
      dom.spark.dataset.dir = outcome.change < 0 ? 'down' : 'up';
    }
  }

  function applyFallback(ticker: MarketTicker): void {
    applyTicker(ticker, makeOutcome(ticker.id, syntheticSeries(ticker)));
  }

  let flight: AbortController | null = null;
  let refreshTimer = 0;
  let loadSeq = 0;

  async function loadPulse(): Promise<void> {
    const seq = (loadSeq += 1);
    if (flight) flight.abort();
    const controller = new AbortController();
    flight = controller;

    if (!apiBase) {
      for (const ticker of TICKERS) applyFallback(ticker);
      if (seq === loadSeq) setFeedState('indicative');
      return;
    }

    // Each ticker paints the moment its own request resolves. Failed tickers
    // fall back to the seeded series once all three promises have settled.
    // The overall status only claims "Live" when every ticker came from the feed.
    const tasks = TICKERS.map(async (ticker): Promise<boolean> => {
      const closes = await fetchCloses(apiBase, ticker.id, controller.signal);
      if (seq === loadSeq) applyTicker(ticker, makeOutcome(ticker.id, closes));
      return true;
    });

    const settled = await Promise.allSettled(tasks);
    if (seq !== loadSeq) return;

    let allLive = true;
    settled.forEach((result, index) => {
      const ticker = TICKERS[index];
      if (!ticker) return;
      if (result.status === 'rejected') {
        allLive = false;
        applyFallback(ticker);
      }
    });
    setFeedState(allLive ? 'live' : 'indicative');
  }

  function stopPulse(): void {
    loadSeq += 1;
    if (flight) {
      flight.abort();
      flight = null;
    }
    if (refreshTimer) {
      window.clearInterval(refreshTimer);
      refreshTimer = 0;
    }
  }

  function startPulse(): void {
    if (refreshTimer) return;
    void loadPulse();
    refreshTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadPulse();
    }, REFRESH_MS);
  }

  window.addEventListener('pagehide', stopPulse);
  window.addEventListener('pageshow', (event: PageTransitionEvent) => {
    if (event.persisted) startPulse();
  });
  startPulse();
}

/* ------------------------------------------------------------------ */
/* Holographic sheen + magnetic tilt (pointer-fine, motion-allowed)    */
/* ------------------------------------------------------------------ */

function mountHolographic(root: HTMLElement, anchor: HTMLElement): void {
  if (typeof window.matchMedia !== 'function') return;
  const finePointer = window.matchMedia('(hover: hover) and (pointer: fine)');
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const canInteract = (): boolean => finePointer.matches && !reducedMotion.matches;

  const customProps = [
    '--cmd-mx',
    '--cmd-my',
    '--cmd-rx',
    '--cmd-ry',
    '--cmd-tx',
    '--cmd-ty',
  ] as const;

  let rafId = 0;
  let pointerX = 0;
  let pointerY = 0;

  const reset = (): void => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    for (const prop of customProps) root.style.removeProperty(prop);
  };

  const apply = (): void => {
    rafId = 0;
    if (!canInteract()) {
      reset();
      return;
    }
    const rect = anchor.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const x = Math.max(0, Math.min(1, (pointerX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (pointerY - rect.top) / rect.height));
    const relX = (x - 0.5) * 2;
    const relY = (y - 0.5) * 2;

    root.style.setProperty('--cmd-mx', `${(x * 100).toFixed(2)}%`);
    root.style.setProperty('--cmd-my', `${(y * 100).toFixed(2)}%`);
    root.style.setProperty('--cmd-rx', `${(-relY * 2.8).toFixed(2)}deg`);
    root.style.setProperty('--cmd-ry', `${(relX * 3.6).toFixed(2)}deg`);
    root.style.setProperty('--cmd-tx', `${(relX * 4).toFixed(2)}px`);
    root.style.setProperty('--cmd-ty', `${(relY * 2.6).toFixed(2)}px`);
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (!canInteract() || event.pointerType === 'touch') return;
    pointerX = event.clientX;
    pointerY = event.clientY;
    if (!rafId) rafId = requestAnimationFrame(apply);
  };

  const onPointerLeave = (): void => reset();
  const onMediaChange = (): void => {
    if (!canInteract()) reset();
  };

  anchor.addEventListener('pointermove', onPointerMove, { passive: true });
  anchor.addEventListener('pointerleave', onPointerLeave, { passive: true });
  anchor.addEventListener('pointercancel', onPointerLeave, { passive: true });
  window.addEventListener('blur', onPointerLeave);
  window.addEventListener('pagehide', onPointerLeave);
  finePointer.addEventListener?.('change', onMediaChange);
  reducedMotion.addEventListener?.('change', onMediaChange);
}

/* ------------------------------------------------------------------ */
/* Mount                                                               */
/* ------------------------------------------------------------------ */

export function mountCommandBar(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const rootCandidate = document.querySelector<HTMLElement>('[data-cmd-bar]');
  if (!rootCandidate || rootCandidate.dataset.cmdMounted === '1') return;

  const field = rootCandidate.querySelector<HTMLInputElement>('#cmdInput');
  const form = rootCandidate.querySelector<HTMLFormElement>('.cmd-form');
  const panel = rootCandidate.querySelector<HTMLElement>('#cmdResults');
  const anchor = rootCandidate.querySelector<HTMLElement>('.cmd-anchor');
  if (!field || !form || !panel || !anchor) return;

  // Explicit non-null aliases keep the nested handlers strictly typed.
  const root: HTMLElement = rootCandidate;
  const input: HTMLInputElement = field;
  const results: HTMLElement = panel;
  root.dataset.cmdMounted = '1';

  /* Keyboard shortcut chip: ⌘K on Apple devices, Ctrl K elsewhere. */
  const kbdChip = root.querySelector<HTMLElement>('#cmdKbd');
  if (kbdChip) {
    const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
    kbdChip.textContent = isMac ? '⌘K' : 'Ctrl K';
  }

  /* ---------- Search index + combobox ---------- */
  const { entries, quick } = buildSearchIndex();
  let current: CategorizedEntry[] = [];
  let activeIndex = -1;
  let isOpen = false;

  function appendHighlighted(parent: HTMLElement, label: string, query: string): void {
    if (!query) {
      parent.textContent = label;
      return;
    }
    const lower = label.toLowerCase();
    let cursor = 0;
    let match = lower.indexOf(query, cursor);
    if (match < 0) {
      parent.textContent = label;
      return;
    }
    while (match !== -1) {
      if (match > cursor) parent.appendChild(document.createTextNode(label.slice(cursor, match)));
      const bold = document.createElement('b');
      bold.textContent = label.slice(match, match + query.length);
      parent.appendChild(bold);
      cursor = match + query.length;
      match = lower.indexOf(query, cursor);
    }
    if (cursor < label.length) parent.appendChild(document.createTextNode(label.slice(cursor)));
  }

  function clearResults(): void {
    while (results.firstChild) results.removeChild(results.firstChild);
  }

  function filterEntries(rawQuery: string): CategorizedEntry[] {
    const query = rawQuery.trim().toLowerCase();
    if (!query) return quick;
    return entries
      .filter((entry) => `${entry.label} ${entry.keys}`.toLowerCase().includes(query))
      .slice(0, 8);
  }

  function renderResults(): void {
    const query = input.value.trim().toLowerCase();
    const items = filterEntries(input.value);
    current = items;
    activeIndex = items.length > 0 ? 0 : -1;
    clearResults();
    results.scrollTop = 0;

    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'cmd-empty';
      empty.setAttribute('role', 'presentation');
      empty.textContent = 'No matches — try "gold", "structure" or "execution".';
      results.appendChild(empty);
      input.setAttribute('aria-activedescendant', '');
      return;
    }

    const fragment = document.createDocumentFragment();
    items.forEach((item, index) => {
      const option = document.createElement('div');
      option.className = 'cmd-option';
      option.id = `cmd-opt-${index}`;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', index === activeIndex ? 'true' : 'false');
      option.dataset.index = String(index);
      option.dataset.href = item.href;

      const icon = document.createElement('span');
      icon.className = 'cmd-option-icon';
      icon.setAttribute('aria-hidden', 'true');
      icon.textContent = item.icon;

      const label = document.createElement('span');
      label.className = 'cmd-option-label';
      appendHighlighted(label, item.label, query);

      const badge = document.createElement('span');
      badge.className = 'cmd-option-badge';
      badge.textContent = item.category;

      const arrow = document.createElement('span');
      arrow.className = 'cmd-option-arrow';
      arrow.setAttribute('aria-hidden', 'true');
      arrow.textContent = '→';

      option.append(icon, label, badge, arrow);
      fragment.appendChild(option);
    });
    results.appendChild(fragment);
    input.setAttribute('aria-activedescendant', activeIndex >= 0 ? `cmd-opt-${activeIndex}` : '');
  }

  function showResults(): void {
    renderResults();
    isOpen = true;
    results.hidden = false;
    results.classList.add('is-open');
    root.dataset.open = 'true';
    input.setAttribute('aria-expanded', 'true');
  }

  function hideResults(): void {
    isOpen = false;
    activeIndex = -1;
    results.hidden = true;
    results.classList.remove('is-open');
    root.dataset.open = 'false';
    input.setAttribute('aria-expanded', 'false');
    input.setAttribute('aria-activedescendant', '');
  }

  function setActive(nextIndex: number, scroll: boolean): void {
    const options = Array.from(results.querySelectorAll<HTMLElement>('[role="option"]'));
    if (options.length === 0) {
      activeIndex = -1;
      input.setAttribute('aria-activedescendant', '');
      return;
    }
    activeIndex = ((nextIndex % options.length) + options.length) % options.length;
    options.forEach((option, index) => {
      option.setAttribute('aria-selected', index === activeIndex ? 'true' : 'false');
    });
    const active = options[activeIndex];
    if (active) {
      input.setAttribute('aria-activedescendant', active.id);
      if (scroll) active.scrollIntoView({ block: 'nearest' });
    }
  }

  function navigate(href: string): void {
    if (!href) return;
    hideResults();
    window.location.assign(href);
  }

  function focusInput(selectAll: boolean): void {
    input.focus();
    if (selectAll) input.select();
    if (!isOpen) showResults();
  }

  function optionFromEvent(target: EventTarget | null): HTMLElement | null {
    if (!(target instanceof Element)) return null;
    const option = target.closest<HTMLElement>('[role="option"]');
    return option && results.contains(option) ? option : null;
  }

  function indexOfOption(option: HTMLElement): number {
    const index = Number(option.dataset.index ?? '-1');
    return Number.isInteger(index) && index >= 0 && index < current.length ? index : -1;
  }

  form.addEventListener('submit', (event: SubmitEvent) => {
    event.preventDefault();
    if (!isOpen) showResults();
    if (current.length === 0) return;
    const target = current[activeIndex] ?? current[0];
    if (target) navigate(target.href);
  });

  input.addEventListener('focus', () => {
    if (!isOpen) showResults();
  });

  input.addEventListener('click', () => {
    if (!isOpen) showResults();
  });

  input.addEventListener('input', () => {
    if (!isOpen) showResults();
    else renderResults();
  });

  input.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!isOpen) {
        showResults();
        return;
      }
      if (current.length > 0) setActive(activeIndex + 1, true);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!isOpen) {
        showResults();
        return;
      }
      if (current.length > 0) setActive(activeIndex - 1, true);
      return;
    }
    if (event.key === 'Enter') {
      if (isOpen && current.length > 0) {
        event.preventDefault();
        const target = current[activeIndex] ?? current[0];
        if (target) navigate(target.href);
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      hideResults();
      input.blur();
    }
  });

  results.addEventListener('pointerdown', (event: PointerEvent) => {
    const option = optionFromEvent(event.target);
    // Only cancel on options: this keeps focus on the input so focusout does not
    // close the panel before click, while leaving the scrollbar draggable.
    if (!option) return;
    event.preventDefault();
    const index = indexOfOption(option);
    if (index >= 0) setActive(index, false);
  });

  results.addEventListener('pointerover', (event: PointerEvent) => {
    if (!isOpen || event.pointerType === 'touch') return;
    const option = optionFromEvent(event.target);
    if (!option) return;
    const index = indexOfOption(option);
    if (index >= 0 && index !== activeIndex) setActive(index, false);
  });

  results.addEventListener('click', (event: MouseEvent) => {
    const option = optionFromEvent(event.target);
    if (!option) return;
    const index = indexOfOption(option);
    const href = index >= 0 ? current[index]?.href : undefined;
    if (href) navigate(href);
  });

  document.addEventListener(
    'pointerdown',
    (event: PointerEvent) => {
      if (!isOpen) return;
      if (event.target instanceof Node && root.contains(event.target)) return;
      hideResults();
    },
    { passive: true },
  );

  root.addEventListener('focusout', (event: FocusEvent) => {
    if (!isOpen) return;
    const next = event.relatedTarget;
    if (next instanceof Node && root.contains(next)) return;
    hideResults();
  });

  document.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    const key = event.key;

    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && key.toLowerCase() === 'k') {
      event.preventDefault();
      focusInput(true);
      return;
    }

    if (key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const target = event.target;
      const editable =
        target instanceof HTMLElement &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if (!editable && !isOpen) {
        event.preventDefault();
        focusInput(false);
      }
      return;
    }

    if (key === 'Escape') {
      const active = document.activeElement;
      if (!isOpen && !(active instanceof HTMLElement && root.contains(active))) return;
      hideResults();
      if (active instanceof HTMLElement && root.contains(active)) active.blur();
    }
  });

  /* ---------- Holographic + magnetic craft ---------- */
  mountHolographic(root, anchor);

  /* ---------- Live / indicative market pulse ---------- */
  mountPulse(root);
}
