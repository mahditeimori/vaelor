/**
 * Institutional Market Structure & Macro Terminal — client engine.
 *
 * Fully automated, zero manual refresh:
 *  - TradingView Advanced Real-Time chart (tv.js CDN) when reachable
 *  - Automatic Lightweight Charts fallback fed by the Worker `/api/chart` proxy,
 *    so a live price chart is ALWAYS visible even if TradingView is blocked
 *  - CFTC COT visualizer (candle / histogram / line)
 *  - 60-second silent poll of /api/terminal/state with cache busting
 */
import {
  createChart,
  createSeriesMarkers,
  ColorType,
  CrosshairMode,
  CandlestickSeries,
  BarSeries,
  HistogramSeries,
  LineSeries,
  LineStyle,
  type IChartApi,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
} from 'lightweight-charts';

/**
 * Base URL of the Cloudflare Worker that owns the macro/COT pipeline.
 * Overridable per page with `data-api="https://…"` on #institutional-chart-section.
 */
const API_BASE = (
  document.getElementById('institutional-chart-section')?.getAttribute('data-api') ?? ''
).replace(/\/+$/, '');

/* ------------------------------------------------------------------ */
/* Types (mirror of the /api/terminal/state payload)                   */
/* ------------------------------------------------------------------ */

interface CotCandle { open: number; high: number; low: number; close: number }
interface CotSeriesRow {
  date: string; oi: number; commLong: number; commShort: number;
  nonCommLong: number; nonCommShort: number; nonCommSpread: number; totRepLong: number;
  commNet: number; commNetChange: number | null; nonCommNet: number;
  nonCommNetChange: number | null; oiChange: number | null; candle: CotCandle | null;
}
interface CategorySnapshot {
  date: string; oi: number; source: 'disaggregated' | 'financial';
  categories: Record<string, { long: number; short: number }>;
}
interface CotCache {
  instrumentId: string; updatedAt: string; source: string; reportDate: string | null;
  series: CotSeriesRow[]; snapshot: CategorySnapshot | null;
}
interface MarketCache {
  instrumentId: string; updatedAt: string; provider: string; lastPrice: number | null;
  dailyVolume: number | null; dailyVolumeDelta: number | null; openInterest: number | null;
  openInterestSource: 'yahoo-quote' | 'cftc-fallback' | null;
  series: { date: string; close: number | null; volume: number | null }[];
}
interface InstrumentState {
  id: string; displayName: string; tvLiveSymbol: string; tvFuturesSymbol: string;
  yahooFuturesTicker: string; finvizCode: string;
  cot: CotCache | null; market: MarketCache | null;
  kpis: {
    commercialNet: number | null; commercialNetChange: number | null; commercialLabel: string;
    nonCommercialNet: number | null; nonCommercialNetChange: number | null; nonCommercialLabel: string;
    openInterest: number | null; openInterestChange: number | null;
    dailyVolume: number | null; dailyVolumeDelta: number | null; institutionalRatio: number | null;
  };
}
interface TerminalState {
  generatedAt: string; serverTime: string;
  sync: {
    cftc: { ok: boolean; lastSuccessAt: string | null; latestReportDate: string | null; error: string | null };
    volumeOi: { ok: boolean; lastSuccessAt: string | null; error: string | null };
    bootstrap: { ranAt: string | null; cotSynced: boolean; volumeSynced: boolean };
  };
  instruments: InstrumentState[];
}
interface ChartBar { time: number; open: number; high: number; low: number; close: number; volume: number }
interface ChartPayload { symbol: string; interval: string; bars: ChartBar[] }

declare global {
  interface Window { TradingView?: any }
}

/* ------------------------------------------------------------------ */
/* DOM helpers                                                         */
/* ------------------------------------------------------------------ */

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el;
}

const el = (id: string): HTMLElement | null => document.getElementById(id);

const esc = (v: string | number | null | undefined): string =>
  String(v ?? '').replace(/[&<>"']/g, (c) =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;',
  );

const POLL_INTERVAL_MS = 60_000;
const TV_LOAD_TIMEOUT_MS = 15000;

/* ------------------------------------------------------------------ */
/* Module state                                                        */
/* ------------------------------------------------------------------ */

let state: TerminalState | null = null;
let activeId = 'gold';
let cotMode: 'candles' | 'histo' | 'line' = 'candles';
let chartType = '1';
let timeframe = '15';
let tvTimezone = 'Etc/UTC';
let tvStudyPreset = 'none';
let hubChart: IChartApi | null = null;
let hubPrice: ISeriesApi<'Candlestick'> | null = null;
let hubComm: ISeriesApi<'Line'> | null = null;
let hubSpec: ISeriesApi<'Line'> | null = null;
let hubOi: ISeriesApi<'Line'> | null = null;
let hubStarted = false;
let hubLoading = false;
let hubInstrument = '';
const hubShow = { price: true, cot: true, oi: true };
let cotLwChart: IChartApi | null = null;
let cotLwSeries: ISeriesApi<any>[] = [];
let polling = false;
let chartEngine: 'none' | 'tradingview' | 'fallback' | 'strategy' = 'none';
let lwLiveChart: IChartApi | null = null;
let lwLiveSeries: ISeriesApi<any>[] = [];
let lwLoading = false;

/* Owner strategy terminal state. */
interface OwnerStrategyMeta {
  strategyId: string;
  title: string;
  description?: string;
  language?: string;
  symbol?: string;
  interval?: string;
  addedAt?: number;
}

interface StrategyPlot {
  id: string;
  title: string;
  pane: 'main' | 'separate';
  color?: string;
  data: { time: number; value: number }[];
}

interface StrategyMarker {
  time: number;
  position: 'aboveBar' | 'belowBar';
  shape: 'arrowUp' | 'arrowDown' | 'circle';
  text: string;
  color?: string;
}

interface StrategyRunPayload {
  ok: boolean;
  strategy: OwnerStrategyMeta;
  result: {
    symbol: string;
    interval: string;
    lastBarTime: number;
    bars: ChartBar[];
    plots: StrategyPlot[];
    markers: StrategyMarker[];
    ticket: { side: 'buy' | 'sell'; entry: number; sl: number; tp: number; barTime: number } | null;
    position: { side: 'buy' | 'sell'; entry: number; sl: number; tp: number; entryTime: number } | null;
    stats: { trades: number; wins: number; winRate: number; avgR: number; maxDrawdown: number };
  };
  error?: string;
}

let strategyList: OwnerStrategyMeta[] = [];
let activeStrategy: OwnerStrategyMeta | null = null;
let strategyChart: IChartApi | null = null;
let strategyCandle: ISeriesApi<'Candlestick'> | null = null;
let strategyVolume: ISeriesApi<'Histogram'> | null = null;
let strategyPlotSeries: ISeriesApi<'Line'>[] = [];
let strategyMarkerApi: ISeriesMarkersPluginApi<Time> | null = null;
let strategyPriceLines: any[] = [];
let strategyLoading = false;
let strategyTimer: number | null = null;
let strategyLastBar = 0;

const FALLBACK_SYMBOL = 'FOREXCOM:XAUUSD';

const current = (): InstrumentState | null =>
  state?.instruments.find((i) => i.id === activeId) ?? state?.instruments[0] ?? null;

/* ------------------------------------------------------------------ */
/* Formatting                                                          */
/* ------------------------------------------------------------------ */

const fmt = (n?: number | null): string =>
  n == null ? '—' : Math.round(n).toLocaleString('en-US');

const fmtSigned = (n: number | null): string =>
  n == null ? '—' : (n > 0 ? '+' : '') + Math.round(n).toLocaleString('en-US');

const fmtTime = (iso: string | null | undefined): string =>
  iso ? new Date(iso).toUTCString().replace('GMT', 'UTC') : '—';

const signClass = (n: number | null): string => (n == null ? '' : n > 0 ? 'pos' : 'neg');

/* ------------------------------------------------------------------ */
/* Pulse indicator                                                     */
/* ------------------------------------------------------------------ */

function setPulse(kind: 'connecting' | 'live' | 'dead', label: string): void {
  const dot = el('pulseDot');
  const labelEl = el('pulseLabel');
  if (dot) {
    dot.className = `pulse-dot ${
      kind === 'live' ? 'pulse-live' : kind === 'dead' ? 'pulse-dead' : 'pulse-connecting'
    }`;
  }
  if (labelEl) labelEl.textContent = label;
}

/* ------------------------------------------------------------------ */
/* TradingView Advanced Chart embed (full drawing toolbar)             */
/* ------------------------------------------------------------------ */

const TV_EMBED_SRC = 'https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js';
let tvEmbedWatchdog: number | null = null;

/** Map the terminal timeframe buttons to TradingView intervals. */
function tvInterval(): string {
  switch (timeframe) {
    case '1': return '1';
    case '5': return '5';
    case '15': return '15';
    case '60': return '60';
    case '240': return '240';
    case 'D': return 'D';
    case 'W': return 'W';
    default: return '15';
  }
}

/** 1 = candles, 0 = bars, 2 = line — same mapping as TradingView. */
function tvStyle(): string {
  return chartType === '2' ? '2' : chartType === '0' ? '0' : '1';
}

/**
 * Indicator presets for the TradingView embed. Objects (never bare strings)
 * are required so several studies can be stacked without breaking the embed.
 */
function tvStudies(): Array<{ id: string; inputs?: Record<string, number> }> {
  switch (tvStudyPreset) {
    case 'ema':
      return [
        { id: 'MAExp@tv-basicstudies', inputs: { length: 20 } },
        { id: 'MAExp@tv-basicstudies', inputs: { length: 50 } },
        { id: 'MAExp@tv-basicstudies', inputs: { length: 200 } },
      ];
    case 'rsi':
      return [{ id: 'RSI@tv-basicstudies' }];
    case 'macd':
      return [{ id: 'MACD@tv-basicstudies' }];
    case 'bb':
      return [{ id: 'BB@tv-basicstudies' }];
    case 'combo':
      return [
        { id: 'MAExp@tv-basicstudies', inputs: { length: 20 } },
        { id: 'MAExp@tv-basicstudies', inputs: { length: 50 } },
        { id: 'RSI@tv-basicstudies' },
        { id: 'MACD@tv-basicstudies' },
      ];
    default:
      return [];
  }
}

function syncEngineButtons(): void {
  document.querySelectorAll<HTMLButtonElement>('#engineBtns button').forEach((b) => {
    const on = b.dataset.engine === chartEngine;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  syncEngineControls();
}

/**
 * The asset/pair pill belongs to the Basic engine only — TradingView carries
 * its own symbol search. Timezone and indicator selects only affect the
 * TradingView embed, so they are disabled while Basic is active.
 */
function syncEngineControls(): void {
  const isTv = chartEngine === 'tradingview';
  const pill = el('tqInstrument');
  if (pill) pill.hidden = isTv || chartEngine === 'strategy';

  const tz = el('tvTimezone') as HTMLSelectElement | null;
  if (tz) {
    tz.disabled = !isTv;
    tz.value = tvTimezone;
  }
  const studies = el('tvStudies') as HTMLSelectElement | null;
  if (studies) {
    studies.disabled = !isTv;
    studies.value = tvStudyPreset;
  }
}

/**
 * Render the official TradingView Advanced Chart widget. It ships the complete
 * TradingView toolbar: drawing tools, Fibonacci, indicators, symbol search.
 */
function renderTradingView(): void {
  const host = el('tv-live-chart');
  if (!host) return;

  chartEngine = 'tradingview';
  syncEngineButtons();
  setPulse('connecting', 'CONNECTING TO TRADINGVIEW…');

  const lw = el('lw-live-chart');
  if (lw) lw.hidden = true;
  const strategyHost = el('strategy-live-chart');
  if (strategyHost) strategyHost.hidden = true;
  strategyStripVisible(false);
  const fallbackNote = el('tvFallback');
  if (fallbackNote) fallbackNote.hidden = true;
  host.style.display = '';
  host.innerHTML = '';

  const container = document.createElement('div');
  container.className = 'tradingview-widget-container';
  container.style.cssText = 'width:100%;height:100%';
  const widgetHost = document.createElement('div');
  widgetHost.className = 'tradingview-widget-container__widget';
  widgetHost.style.cssText = 'width:100%;height:100%';
  container.appendChild(widgetHost);
  host.appendChild(container);

  const inst = current();
  const symbol = inst?.tvLiveSymbol ?? FALLBACK_SYMBOL;

  const script = document.createElement('script');
  script.type = 'text/javascript';
  script.async = true;
  script.src = TV_EMBED_SRC;
  script.innerHTML = JSON.stringify({
    autosize: true,
    symbol,
    interval: tvInterval(),
    timezone: tvTimezone,
    theme: 'dark',
    style: tvStyle(),
    locale: 'en',
    enable_publishing: false,
    allow_symbol_change: true,
    withdateranges: true,
    hide_side_toolbar: false,
    hide_top_toolbar: false,
    hide_legend: false,
    hide_volume: false,
    save_image: false,
    calendar: false,
    details: false,
    studies: tvStudies(),
    support_host: 'https://www.tradingview.com',
  });
  script.onerror = () => {
    if (chartEngine === 'tradingview') activateFallbackChart('TradingView embed blocked');
  };
  container.appendChild(script);

  const foot = el('liveFoot');
  if (foot) {
    foot.innerHTML =
      'Engine: <b>TradingView Advanced Chart</b> · drawing tools, Fibonacci, indicators and symbol ' +
      'search enabled · Data: TradingView real-time feed';
  }

  // The embed gives no ready callback, so watch for its iframe. A mutation
  // observer flips the status the moment the chart appears; the timeout is
  // only the failure path.
  if (tvEmbedWatchdog) window.clearTimeout(tvEmbedWatchdog);
  const readyObserver = new MutationObserver(() => {
    if (!host.querySelector('iframe')) return;
    readyObserver.disconnect();
    if (tvEmbedWatchdog) window.clearTimeout(tvEmbedWatchdog);
    if (chartEngine === 'tradingview') {
      setPulse('live', 'TRADINGVIEW CHARTS · DRAWING TOOLS ENABLED');
    }
  });
  readyObserver.observe(container, { childList: true, subtree: true });
  tvEmbedWatchdog = window.setTimeout(() => {
    readyObserver.disconnect();
    if (host.querySelector('iframe')) {
      setPulse('live', 'TRADINGVIEW CHARTS · DRAWING TOOLS ENABLED');
    } else if (chartEngine === 'tradingview') {
      activateFallbackChart('TradingView did not render');
    }
  }, TV_LOAD_TIMEOUT_MS);
}

/* ------------------------------------------------------------------ */
/* Lightweight Charts — guaranteed live price fallback                 */
/* ------------------------------------------------------------------ */

const LW_LAYOUT = {
  background: { type: ColorType.Solid, color: '#0B0E14' },
  textColor: '#8B93A1',
  fontSize: 11,
  attributionLogo: false,
};
const LW_GRID = {
  vertLines: { color: '#1D232D' },
  horzLines: { color: '#1D232D' },
};

/** Measure a container, falling back to sane defaults when hidden. */
function measure(container: HTMLElement): { width: number; height: number } {
  const rect = container.getBoundingClientRect();
  return {
    width: Math.max(1, Math.floor(rect.width || container.clientWidth || 320)),
    height: Math.max(1, Math.floor(rect.height || container.clientHeight || 300)),
  };
}

/** Create a chart at the container's real pixel size and keep it in sync. */
function mountChart(container: HTMLElement, onResize: (c: IChartApi) => void): IChartApi {
  const { width, height } = measure(container);
  const chart = createChart(container, {
    width,
    height,
    layout: LW_LAYOUT,
    grid: LW_GRID,
    rightPriceScale: { borderColor: '#262C36' },
    timeScale: { borderColor: '#262C36' },
    crosshair: { mode: CrosshairMode.Normal },
  });
  // Lightweight Charts defers canvas bitmap sizing to an animation frame. In a
  // background/throttled tab that frame never runs, leaving a blurry 300×150
  // bitmap stretched over the container. resize() sizes the bitmap immediately.
  forceChartSize(chart, width, height);
  const ro = new ResizeObserver(() => {
    const r = container.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      forceChartSize(chart, Math.floor(r.width), Math.floor(r.height));
    }
    onResize(chart);
  });
  ro.observe(container);
  (chart as any).__ro = ro;
  return chart;
}

/** Apply a size synchronously to both layout and canvas bitmap. */
function forceChartSize(chart: IChartApi, width: number, height: number): void {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  try {
    (chart as any).resize?.(w, h, true);
  } catch {
    try { chart.applyOptions({ width: w, height: h }); } catch { /* ignore */ }
  }
}

function teardownChart(chart: IChartApi | null): void {
  if (!chart) return;
  try { (chart as any).__ro?.disconnect?.(); } catch { /* ignore */ }
  try { chart.remove(); } catch { /* ignore */ }
}

/** Map the UI timeframe button to Yahoo range + interval. */
function yahooWindow(): { range: string; interval: string } {
  switch (timeframe) {
    case '1': return { range: '1d', interval: '1m' };
    case '5': return { range: '5d', interval: '5m' };
    case '15': return { range: '5d', interval: '15m' };
    case '60': return { range: '1mo', interval: '1h' };
    case '240': return { range: '3mo', interval: '1h' };
    case 'D': return { range: '1y', interval: '1d' };
    case 'W': return { range: '2y', interval: '1wk' };
    default: return { range: '5d', interval: '15m' };
  }
}

function activateFallbackChart(reason: string): void {
  chartEngine = 'fallback';
  syncEngineButtons();
  setPulse('live', 'LIVE CHART ACTIVE · AUTOMATED FEED');

  const tvContainer = el('tv-live-chart');
  if (tvContainer) {
    tvContainer.style.display = 'none';
    // Kill the embed iframe so TradingView stops streaming in the background.
    tvContainer.innerHTML = '';
  }
  const lwContainer = el('lw-live-chart');
  if (lwContainer) lwContainer.hidden = false;
  const strategyHost = el('strategy-live-chart');
  if (strategyHost) strategyHost.hidden = true;
  strategyStripVisible(false);
  const fallback = el('tvFallback');
  if (fallback) fallback.hidden = true;

  // Keep a clear note in the chart footer about the engine switch.
  const foot = el('liveFoot');
  if (foot) {
    foot.innerHTML =
      `Engine: <b>Basic</b> (Lightweight Charts — ${reason}) · Data: automated Yahoo OHLC proxy ` +
      '· switch back to TradingView any time — no manual refresh required';
  }

  buildLiveFallbackChart();
  void loadLiveFallbackData();
}

function buildLiveFallbackChart(): void {
  const container = el('lw-live-chart');
  if (!container) return;
  teardownChart(lwLiveChart);
  lwLiveChart = null;
  lwLiveSeries = [];

  lwLiveChart = mountChart(container, () => {
    // No-op: mountChart already applies the new size.
  });
  lwLiveChart.applyOptions({
    rightPriceScale: { borderColor: '#262C36', scaleMargins: { top: 0.08, bottom: 0.28 } },
    timeScale: { borderColor: '#262C36', timeVisible: true, secondsVisible: false },
  });

  const chart = lwLiveChart;

  if (chartType === '2') {
    const s = chart.addSeries(LineSeries, { color: '#c9a24b', lineWidth: 2, priceLineVisible: false });
    lwLiveSeries = [s];
  } else if (chartType === '0') {
    const s = chart.addSeries(BarSeries, {
      upColor: '#3DD68C',
      downColor: '#E0656B',
    });
    lwLiveSeries = [s];
  } else {
    const s = chart.addSeries(CandlestickSeries, {
      upColor: '#3DD68C',
      downColor: '#E0656B',
      borderUpColor: '#3DD68C',
      borderDownColor: '#E0656B',
      wickUpColor: '#3DD68C',
      wickDownColor: '#E0656B',
    });
    const vol = chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: 'volume',
      priceLineVisible: false,
      lastValueVisible: false,
    });
    chart.priceScale('volume').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    lwLiveSeries = [s, vol];
  }
}

async function loadLiveFallbackData(): Promise<void> {
  if (chartEngine !== 'fallback' || lwLoading) return;
  const inst = current();
  if (!inst) return;
  lwLoading = true;
  try {
    const { range, interval } = yahooWindow();
    const url = `${API_BASE}/api/chart?id=${encodeURIComponent(inst.id)}&range=${range}&interval=${interval}&t=${Date.now()}`;
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = (await res.json()) as ChartPayload;
    if (!lwLiveChart || !payload.bars?.length) return;

    const bars = payload.bars;
    if (chartType === '2') {
      (lwLiveSeries[0] as ISeriesApi<'Line'>).setData(bars.map((b) => ({ time: b.time as any, value: b.close })));
    } else if (chartType === '0') {
      (lwLiveSeries[0] as ISeriesApi<'Bar'>).setData(
        bars.map((b) => ({ time: b.time as any, open: b.open, high: b.high, low: b.low, close: b.close })),
      );
    } else {
      (lwLiveSeries[0] as ISeriesApi<'Candlestick'>).setData(
        bars.map((b) => ({ time: b.time as any, open: b.open, high: b.high, low: b.low, close: b.close })),
      );
      (lwLiveSeries[1] as ISeriesApi<'Histogram'>).setData(
        bars.map((b) => ({
          time: b.time as any,
          value: b.volume,
          color: b.close >= b.open ? 'rgba(61,214,140,0.35)' : 'rgba(224,101,107,0.35)',
        })),
      );
    }
    lwLiveChart.timeScale().fitContent();
  } catch {
    // Next poll retries automatically.
  } finally {
    lwLoading = false;
  }
}

/* ------------------------------------------------------------------ */
/* Owner strategy terminal                                             */
/* ------------------------------------------------------------------ */

const STRATEGY_COLORS = ['#A78BFA', '#3ED598', '#F5A524', '#5B9DFF', '#F0656F', '#2DD4BF'];

function priceFmt(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  const digits = abs >= 1000 ? 2 : abs >= 10 ? 3 : 5;
  return value.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function strategyStripVisible(visible: boolean): void {
  const strip = el('strategyStrip');
  if (strip) strip.hidden = !visible;
}

function buildStrategyChart(): void {
  const container = el('strategy-live-chart');
  if (!container) return;

  teardownChart(strategyChart);
  strategyChart = null;
  strategyCandle = null;
  strategyVolume = null;
  strategyPlotSeries = [];
  strategyMarkerApi = null;
  strategyPriceLines = [];
  strategyLastBar = 0;

  const chart = mountChart(container, () => {
    /* mountChart keeps the canvas bitmap in sync. */
  });
  strategyChart = chart;
  chart.applyOptions({
    rightPriceScale: { borderColor: '#262C36', scaleMargins: { top: 0.08, bottom: 0.2 } },
    timeScale: { borderColor: '#262C36', timeVisible: true, secondsVisible: false },
  });

  strategyCandle = chart.addSeries(
    CandlestickSeries,
    {
      upColor: '#3DD68C',
      downColor: '#E0656B',
      borderUpColor: '#3DD68C',
      borderDownColor: '#E0656B',
      wickUpColor: '#3DD68C',
      wickDownColor: '#E0656B',
    },
    0,
  );

  strategyVolume = chart.addSeries(
    HistogramSeries,
    {
      priceFormat: { type: 'volume' },
      priceScaleId: 'volume',
      priceLineVisible: false,
      lastValueVisible: false,
    },
    0,
  );
  chart.priceScale('volume').applyOptions({ scaleMargins: { top: 0.84, bottom: 0 } });
  strategyMarkerApi = createSeriesMarkers(strategyCandle, []);
}

function clearStrategyPriceLines(): void {
  if (!strategyCandle) return;
  for (const line of strategyPriceLines) {
    try {
      strategyCandle.removePriceLine(line);
    } catch {
      /* already removed with the chart */
    }
  }
  strategyPriceLines = [];
}

function clearStrategyChartData(): void {
  try {
    strategyCandle?.setData([]);
    strategyVolume?.setData([]);
    strategyMarkerApi?.setMarkers([]);
  } catch {
    /* chart already rebuilt */
  }
  for (const series of strategyPlotSeries) {
    try {
      strategyChart?.removeSeries(series);
    } catch {
      /* chart already rebuilt */
    }
  }
  strategyPlotSeries = [];
  clearStrategyPriceLines();
}

function renderStrategyPlaceholder(message: string): void {
  chartEngine = 'strategy';
  syncEngineButtons();
  setPulse('live', 'STRATEGY TERMINAL · SERVER-SIDE EVALUATION');

  const tv = el('tv-live-chart');
  if (tv) {
    tv.style.display = 'none';
    tv.innerHTML = '';
  }
  const lw = el('lw-live-chart');
  if (lw) lw.hidden = true;
  const container = el('strategy-live-chart');
  if (container) container.hidden = false;
  const fallback = el('tvFallback');
  if (fallback) fallback.hidden = true;
  strategyStripVisible(true);

  const name = el('strategyName');
  if (name) name.textContent = 'Owner strategy terminal';
  const meta = el('strategyMeta');
  if (meta) meta.textContent = 'Pine source stays on the server · members receive signals only';
  const side = el('strategyTicketSide');
  if (side) {
    side.textContent = 'NO SIGNAL';
    side.className = 'strat-ticket-side is-flat';
  }
  const levels = el('strategyTicketLevels');
  if (levels) levels.textContent = message;
  const stats = el('strategyStats');
  if (stats) stats.innerHTML = '';
  const legend = el('strategyLegend');
  if (legend) legend.innerHTML = '';
  const foot = el('liveFoot');
  if (foot) {
    foot.innerHTML =
      'Engine: <b>Strategy terminal</b> · owner Pine evaluated server-side · ' +
      'candles, plots, entries and the signal ticket update every 30 seconds';
  }

  if (!strategyChart) buildStrategyChart();
  else clearStrategyChartData();
}

async function loadOwnerStrategies(): Promise<void> {
  const select = el('strategySelect') as HTMLSelectElement | null;
  try {
    const res = await fetch('/api/owner/strategies', {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { accept: 'application/json' },
    });
    if (!res.ok) {
      if (select) {
        select.innerHTML = '<option value="">sign in to load owner strategies</option>';
        select.disabled = true;
      }
      if (new URLSearchParams(location.search).has('strategy')) {
        renderStrategyPlaceholder('Sign in to open an owner strategy in the terminal.');
      }
      return;
    }

    const payload = (await res.json()) as { strategies?: OwnerStrategyMeta[] };
    strategyList = (payload.strategies ?? []).filter(
      (strategy) => strategy.strategyId && (strategy.language ?? 'pine') === 'pine',
    );

    if (select) {
      select.innerHTML =
        '<option value="">choose an owner strategy…</option>' +
        strategyList
          .map(
            (strategy) =>
              `<option value="${esc(strategy.strategyId)}">${esc(strategy.title)} · ${esc(
                (strategy.symbol ?? 'gold').toUpperCase(),
              )} ${esc(strategy.interval ?? '15m')}</option>`,
          )
          .join('');
      select.disabled = !strategyList.length;
      if (!strategyList.length) {
        select.innerHTML = '<option value="">no Pine strategies published yet</option>';
      }
    }

    const requested = new URLSearchParams(location.search).get('strategy');
    if (requested && strategyList.some((strategy) => strategy.strategyId === requested)) {
      if (select) select.value = requested;
      await activateStrategy(requested);
    } else if (requested) {
      renderStrategyPlaceholder('That strategy is not in your plan, or it no longer exists.');
    }
  } catch {
    if (select) {
      select.innerHTML = '<option value="">strategies unavailable</option>';
      select.disabled = true;
    }
  }
}

async function activateStrategy(id: string): Promise<void> {
  const strategy = strategyList.find((item) => item.strategyId === id);
  if (!strategy) {
    renderStrategyPlaceholder('Unknown owner strategy.');
    return;
  }

  activeStrategy = strategy;
  chartEngine = 'strategy';
  syncEngineButtons();
  setPulse('live', 'STRATEGY TERMINAL · SERVER-SIDE EVALUATION');
  strategyStripVisible(true);

  const tv = el('tv-live-chart');
  if (tv) {
    tv.style.display = 'none';
    tv.innerHTML = '';
  }
  const lw = el('lw-live-chart');
  if (lw) lw.hidden = true;
  const container = el('strategy-live-chart');
  if (container) container.hidden = false;
  const fallback = el('tvFallback');
  if (fallback) fallback.hidden = true;

  const name = el('strategyName');
  if (name) name.textContent = strategy.title;
  const meta = el('strategyMeta');
  if (meta) {
    meta.textContent = `${(strategy.symbol ?? 'gold').toUpperCase()} · ${strategy.interval ?? '15m'} · source private`;
  }
  const chip = el('strategyChip');
  if (chip) chip.textContent = 'PINE · PRIVATE';

  const select = el('strategySelect') as HTMLSelectElement | null;
  if (select && select.value !== id) select.value = id;

  try {
    const url = new URL(location.href);
    url.searchParams.set('strategy', id);
    history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {
    /* history is optional */
  }

  if (!strategyChart) buildStrategyChart();
  await loadStrategyRun();

  if (strategyTimer) window.clearInterval(strategyTimer);
  strategyTimer = window.setInterval(() => {
    if (chartEngine === 'strategy') void loadStrategyRun();
  }, 30_000);
}

async function loadStrategyRun(): Promise<void> {
  if (!activeStrategy || strategyLoading) return;
  strategyLoading = true;
  try {
    const res = await fetch(
      `/api/strategy/run?id=${encodeURIComponent(activeStrategy.strategyId)}&t=${Date.now()}`,
      {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json' },
      },
    );
    const payload = (await res.json().catch(() => null)) as StrategyRunPayload | null;
    if (!res.ok || !payload?.ok || !payload.result) {
      const message =
        payload?.error === 'tier_required'
          ? 'This strategy is not included in your plan.'
          : payload?.error === 'not_pine'
            ? 'This strategy is not a Pine strategy.'
            : payload?.error === 'chart_unavailable'
              ? 'Price history is temporarily unavailable. Retrying shortly.'
              : payload?.error === 'pine_runtime'
                ? 'The strategy could not be evaluated on the current history.'
                : 'Strategy data is unavailable. Retrying shortly.';
      renderStrategyPlaceholder(message);
      return;
    }
    renderStrategyRun(payload);
  } catch {
    renderStrategyPlaceholder('Network error while loading the strategy. Retrying shortly.');
  } finally {
    strategyLoading = false;
  }
}

function renderStrategyRun(payload: StrategyRunPayload): void {
  const result = payload.result;
  if (!strategyChart || !strategyCandle) buildStrategyChart();
  if (!strategyChart || !strategyCandle) return;

  const bars = result.bars ?? [];
  strategyCandle.setData(
    bars.map((bar) => ({
      time: bar.time as any,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
    })),
  );
  strategyVolume?.setData(
    bars.map((bar) => ({
      time: bar.time as any,
      value: bar.volume ?? 0,
      color: bar.close >= bar.open ? 'rgba(61,214,140,0.28)' : 'rgba(224,101,107,0.28)',
    })),
  );

  for (const series of strategyPlotSeries) {
    try {
      strategyChart.removeSeries(series);
    } catch {
      /* chart already rebuilt */
    }
  }
  strategyPlotSeries = [];

  result.plots.forEach((plot, index) => {
    const series = strategyChart!.addSeries(
      LineSeries,
      {
        color: plot.color ?? STRATEGY_COLORS[index % STRATEGY_COLORS.length],
        lineWidth: 2,
        priceLineVisible: false,
        lastValueVisible: false,
        title: plot.title,
      },
      plot.pane === 'separate' ? 1 : 0,
    );
    series.setData(plot.data.map((point) => ({ time: point.time as any, value: point.value })));
    strategyPlotSeries.push(series);
  });

  try {
    const panes = strategyChart.panes();
    panes[0]?.setStretchFactor(4);
    panes[1]?.setStretchFactor(1.4);
  } catch {
    /* older builds */
  }

  const markers: SeriesMarker<Time>[] = result.markers.map((marker) => ({
    time: marker.time as Time,
    position: marker.position,
    shape: marker.shape,
    text: marker.text,
    color: marker.color ?? '#A78BFA',
  }));
  strategyMarkerApi?.setMarkers(markers);

  clearStrategyPriceLines();
  const levels = result.ticket ?? result.position;
  if (levels) {
    const lines: Array<{ price: number; title: string; color: string }> = [
      { price: levels.entry, title: 'ENTRY', color: '#A78BFA' },
      { price: levels.sl, title: 'SL', color: '#F0656F' },
      { price: levels.tp, title: 'TP', color: '#3ED598' },
    ];
    for (const line of lines) {
      if (!Number.isFinite(line.price)) continue;
      strategyPriceLines.push(
        strategyCandle.createPriceLine({
          price: line.price,
          color: line.color,
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: line.title,
        }),
      );
    }
  }

  if (result.lastBarTime !== strategyLastBar) {
    strategyLastBar = result.lastBarTime;
    strategyChart.timeScale().fitContent();
  }

  const name = el('strategyName');
  if (name) name.textContent = payload.strategy.title;
  const meta = el('strategyMeta');
  if (meta) {
    meta.textContent = `${result.symbol.toUpperCase()} · ${result.interval} · ${bars.length} bars · source private`;
  }
  const chip = el('strategyChip');
  if (chip) chip.textContent = 'PINE · PRIVATE';

  const side = el('strategyTicketSide');
  const detail = el('strategyTicketLevels');
  const ticket = result.ticket ?? result.position;
  if (side && detail) {
    if (ticket) {
      side.textContent = `${ticket.side === 'buy' ? 'BUY' : 'SELL'} ${result.ticket ? 'SIGNAL' : 'POSITION'}`;
      side.className = `strat-ticket-side ${ticket.side === 'sell' ? 'is-sell' : ''}`;
      detail.textContent = `Entry ${priceFmt(ticket.entry)} · SL ${priceFmt(ticket.sl)} · TP ${priceFmt(ticket.tp)}`;
    } else {
      side.textContent = 'NO SIGNAL';
      side.className = 'strat-ticket-side is-flat';
      detail.textContent = 'No entry on the last closed bar. The chart updates every 30 seconds.';
    }
  }

  const stats = el('strategyStats');
  if (stats) {
    stats.innerHTML =
      `<span>Trades <b>${result.stats.trades}</b></span>` +
      `<span>Win <b>${Math.round(result.stats.winRate * 100)}%</b></span>` +
      `<span>Avg R <b>${result.stats.avgR.toFixed(2)}</b></span>` +
      `<span>Max DD <b>${result.stats.maxDrawdown.toFixed(1)}R</b></span>`;
  }

  const legend = el('strategyLegend');
  if (legend) {
    legend.innerHTML = result.plots
      .map(
        (plot, index) =>
          `<span class="strat-legend-item"><span class="strat-dot" style="background:${
            plot.color ?? STRATEGY_COLORS[index % STRATEGY_COLORS.length]
          }"></span>${esc(plot.title)}${plot.pane === 'separate' ? ' · pane' : ''}</span>`,
      )
      .join('');
  }

  const foot = el('liveFoot');
  if (foot) {
    foot.innerHTML =
      'Engine: <b>Strategy terminal</b> · owner Pine evaluated server-side · ' +
      `${result.plots.length} plot${result.plots.length === 1 ? '' : 's'} · ` +
      `${result.markers.length} marker${result.markers.length === 1 ? '' : 's'} · ` +
      'source and rules stay private';
  }

  strategyStripVisible(true);
}

/* ------------------------------------------------------------------ */
/* Tab 2 — self-hosted futures COT & OI chart                          */
/* ------------------------------------------------------------------ */

/**
 * The futures/COT hub is rendered with Lightweight Charts from our own Worker
 * data, so it keeps working on networks that block TradingView. Three panes:
 * price candles, commercial vs large-speculator net, and open interest.
 */
function initHubChart(): void {
  if (hubStarted) return;
  const container = el('tv-cot-chart');
  if (!container) return;
  hubStarted = true;

  const chart = mountChart(container, () => {
    try { chart.timeScale().fitContent(); } catch { /* ignore */ }
  });
  hubChart = chart;

  hubPrice = chart.addSeries(
    CandlestickSeries,
    {
      upColor: '#26a69a',
      downColor: '#ef5350',
      borderUpColor: '#26a69a',
      borderDownColor: '#ef5350',
      wickUpColor: '#26a69a',
      wickDownColor: '#ef5350',
    },
    0,
  );
  hubComm = chart.addSeries(
    LineSeries,
    { color: '#ef5350', lineWidth: 2, priceLineVisible: false },
    1,
  );
  hubSpec = chart.addSeries(
    LineSeries,
    { color: '#26a69a', lineWidth: 2, priceLineVisible: false },
    1,
  );
  hubOi = chart.addSeries(
    LineSeries,
    { color: '#a855f7', lineWidth: 2, priceLineVisible: false, priceFormat: { type: 'volume' } },
    2,
  );

  try {
    const panes = chart.panes();
    panes[0]?.setStretchFactor(4);
    panes[1]?.setStretchFactor(2);
    panes[2]?.setStretchFactor(1.2);
  } catch { /* older builds */ }

  // Panes are laid out on resize, so materialise them once the split is set.
  forceChartSize(chart, container.clientWidth || 640, container.clientHeight || 380);
  renderHubLegend();
  void refreshHubChart(true);
}

function renderHubLegend(): void {
  const legend = el('hubCotLegend');
  if (!legend) return;
  legend.innerHTML =
    '<span class="lg"><span class="sw" style="background:#26a69a"></span><b>Futures price</b> — weekly front-contract candle (green up / red down)</span>' +
    '<span class="lg"><span class="sw" style="background:#ef5350"></span><b>Commercials</b> — net position, middle pane (hedging flow)</span>' +
    '<span class="lg"><span class="sw" style="background:#26a69a"></span><b>Large specs</b> — net position, middle pane (trend flow)</span>' +
    '<span class="lg"><span class="sw" style="background:#a855f7"></span><b>Open interest</b> — total contracts, bottom pane</span>';
}

function applyHubVisibility(): void {
  hubPrice?.applyOptions({ visible: hubShow.price });
  hubComm?.applyOptions({ visible: hubShow.cot });
  hubSpec?.applyOptions({ visible: hubShow.cot });
  hubOi?.applyOptions({ visible: hubShow.oi });
}

/** Load futures price + COT/OI for the active instrument into the hub chart. */
async function refreshHubChart(force = false): Promise<void> {
  if (!hubStarted || !hubChart || hubLoading) return;
  const inst = current();
  if (!inst) return;
  hubLoading = true;
  try {
    if (force || hubInstrument !== inst.id) {
      const url =
        `${API_BASE}/api/chart?id=${encodeURIComponent(inst.id)}` +
        `&range=2y&interval=1wk&t=${Date.now()}`;
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = (await res.json()) as ChartPayload;
      hubPrice?.setData(
        (payload.bars ?? []).map((b) => ({
          time: new Date(b.time * 1000).toISOString().slice(0, 10) as any,
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
        })),
      );
      hubInstrument = inst.id;
    }
    const rows = inst.cot?.series ?? [];
    hubComm?.setData(rows.map((r) => ({ time: r.date as any, value: r.commNet })));
    hubSpec?.setData(rows.map((r) => ({ time: r.date as any, value: r.nonCommNet })));
    hubOi?.setData(rows.map((r) => ({ time: r.date as any, value: r.oi })));
    applyHubVisibility();
    hubChart.timeScale().fitContent();
  } catch {
    // Keep the previous data; the next poll retries automatically.
  } finally {
    hubLoading = false;
  }
}

/* ------------------------------------------------------------------ */
/* Lightweight Charts COT visualizer                                   */
/* ------------------------------------------------------------------ */

function buildCotChart(inst: InstrumentState): void {
  const container = el('cotChart');
  if (!container) return;

  if (cotLwChart) {
    teardownChart(cotLwChart);
    cotLwChart = null;
  }
  cotLwSeries = [];

  const chart = mountChart(container, (c) => {
    // Keep the COT chart fitted after a resize.
    try { c.timeScale().fitContent(); } catch { /* ignore */ }
  });

  const series = inst.cot?.series ?? [];
  const legend = el('cotLegend');

  if (cotMode === 'candles') {
    const s = chart.addSeries(CandlestickSeries, {
      upColor: '#26a69a',
      downColor: '#ef5350',
      borderUpColor: '#26a69a',
      borderDownColor: '#ef5350',
      wickUpColor: '#26a69a',
      wickDownColor: '#ef5350',
    });
    s.setData(
      series
        .filter((r) => r.candle)
        .map((r) => ({
          time: r.date as any,
          open: r.candle!.open,
          high: r.candle!.high,
          low: r.candle!.low,
          close: r.candle!.close,
        })),
    );
    cotLwSeries = [s];
    if (legend) {
      legend.innerHTML =
        '<span class="lg"><span class="sw" style="background:#26a69a"></span><b>Green candle</b> — commercial net position improved week-on-week (close ≥ open)</span>' +
        '<span class="lg"><span class="sw" style="background:#ef5350"></span><b>Red candle</b> — commercial net position deteriorated (close &lt; open)</span>' +
        '<span class="lg"><span class="sw sw-hollow" style="border-color:#8b93a1"></span>Body = commercial net long/short · wick range padded by |Δ open interest|</span>';
    }
  } else if (cotMode === 'histo') {
    const s1 = chart.addSeries(HistogramSeries, { priceFormat: { type: 'volume' } });
    s1.setData(
      series
        .filter((r) => r.commNetChange != null)
        .map((r) => ({
          time: r.date as any,
          value: r.commNetChange!,
          color: r.commNetChange! >= 0 ? 'rgba(239,83,80,0.9)' : 'rgba(239,83,80,0.4)',
        })),
    );
    const s2 = chart.addSeries(HistogramSeries, { priceFormat: { type: 'volume' } });
    s2.setData(
      series
        .filter((r) => r.nonCommNetChange != null)
        .map((r) => ({
          time: r.date as any,
          value: r.nonCommNetChange!,
          color: r.nonCommNetChange! >= 0 ? 'rgba(38,166,154,0.9)' : 'rgba(38,166,154,0.4)',
        })),
    );
    cotLwSeries = [s1, s2];
    if (legend) {
      legend.innerHTML =
        '<span class="lg"><span class="sw" style="background:#ef5350"></span><b>Commercials</b> — red bar, weekly net change (solid = added longs, faded = reduced)</span>' +
        '<span class="lg"><span class="sw" style="background:#26a69a"></span><b>Large speculators</b> — green bar, weekly net change</span>' +
        '<span class="lg"><span class="sw sw-hollow" style="border-color:#8b93a1"></span>Bar above zero = net-long added · below zero = net-long cut</span>';
    }
  } else {
    const s1 = chart.addSeries(LineSeries, { color: '#ef5350', lineWidth: 2, priceLineVisible: false });
    s1.setData(series.map((r) => ({ time: r.date as any, value: r.commNet })));
    const s2 = chart.addSeries(LineSeries, { color: '#26a69a', lineWidth: 2, priceLineVisible: false });
    s2.setData(series.map((r) => ({ time: r.date as any, value: r.nonCommNet })));
    const s3 = chart.addSeries(LineSeries, {
      color: '#a855f7',
      lineWidth: 1,
      priceLineVisible: false,
      priceScaleId: 'right',
    });
    s3.setData(series.map((r) => ({ time: r.date as any, value: r.oi })));
    chart.priceScale('right').applyOptions({ visible: true });
    cotLwSeries = [s1, s2, s3];
    if (legend) {
      legend.innerHTML =
        '<span class="lg"><span class="sw" style="background:#ef5350"></span><b>Red line</b> — commercial / bank net position (hedging flow)</span>' +
        '<span class="lg"><span class="sw" style="background:#26a69a"></span><b>Green line</b> — large-speculator net position (trend flow)</span>' +
        '<span class="lg"><span class="sw" style="background:#a855f7"></span><b>Purple line</b> — total open interest, right scale</span>';
    }
  }

  if (series.length) chart.timeScale().fitContent();
  cotLwChart = chart;
}

/** Silent in-place update: re-feed series data without rebuilding the chart. */
function updateCotChartData(inst: InstrumentState): void {
  if (!cotLwChart) {
    buildCotChart(inst);
    return;
  }
  const series = inst.cot?.series ?? [];
  if (cotMode === 'candles') {
    (cotLwSeries[0] as ISeriesApi<'Candlestick'>).setData(
      series
        .filter((r) => r.candle)
        .map((r) => ({
          time: r.date as any,
          open: r.candle!.open,
          high: r.candle!.high,
          low: r.candle!.low,
          close: r.candle!.close,
        })),
    );
  } else if (cotMode === 'histo') {
    (cotLwSeries[0] as ISeriesApi<'Histogram'>).setData(
      series
        .filter((r) => r.commNetChange != null)
        .map((r) => ({
          time: r.date as any,
          value: r.commNetChange!,
          color: r.commNetChange! >= 0 ? 'rgba(239,83,80,0.9)' : 'rgba(239,83,80,0.4)',
        })),
    );
    (cotLwSeries[1] as ISeriesApi<'Histogram'>).setData(
      series
        .filter((r) => r.nonCommNetChange != null)
        .map((r) => ({
          time: r.date as any,
          value: r.nonCommNetChange!,
          color: r.nonCommNetChange! >= 0 ? 'rgba(38,166,154,0.9)' : 'rgba(38,166,154,0.4)',
        })),
    );
  } else {
    (cotLwSeries[0] as ISeriesApi<'Line'>).setData(series.map((r) => ({ time: r.date as any, value: r.commNet })));
    (cotLwSeries[1] as ISeriesApi<'Line'>).setData(series.map((r) => ({ time: r.date as any, value: r.nonCommNet })));
    (cotLwSeries[2] as ISeriesApi<'Line'>).setData(series.map((r) => ({ time: r.date as any, value: r.oi })));
  }
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

function renderPills(): void {
  renderAssetSelect();
}

/** The single "Asset / Pair" dropdown lives in the sticky quick bar. */
function renderAssetSelect(): void {
  const select = el('assetSelect') as HTMLSelectElement | null;
  if (!select || !state) return;
  select.innerHTML = state.instruments
    .map((i) => {
      const label = i.tvLiveSymbol.includes(':') ? i.tvLiveSymbol.split(':')[1] : i.tvLiveSymbol;
      return `<option value="${i.id}">${i.displayName} · ${label}</option>`;
    })
    .join('');
  select.value = activeId;
  if (!select.dataset.bound) {
    select.dataset.bound = '1';
    select.addEventListener('change', () => switchInstrument(select.value));
  }
}

function renderSyncBadge(): void {
  if (!state) return;
  const badge = el('syncBadge');
  if (!badge) return;
  const { cftc, volumeOi, bootstrap } = state.sync;
  const parts: string[] = [];
  parts.push(
    cftc.latestReportDate
      ? `CFTC report ${cftc.latestReportDate} · synced ${fmtTime(cftc.lastSuccessAt)}`
      : 'CFTC: initial bootstrap in progress…',
  );
  parts.push(volumeOi.ok ? `Futures Vol/OI ${fmtTime(volumeOi.lastSuccessAt)}` : 'Futures Vol/OI: pending');
  if (!cftc.ok || !volumeOi.ok) parts.push('⚠ partial — retrying automatically');
  badge.textContent = `Last automated CFTC & CME sync — ${parts.join(' · ')}${
    bootstrap.ranAt ? ' · next check: 60s' : ''
  }`;
}

function renderKpis(inst: InstrumentState): void {
  const grid = el('kpiGrid');
  if (!grid) return;
  const k = inst.kpis;
  const cards: string[] = [
    `<div class="kpi">
      <div class="kpi-label">COMMERCIAL / BANK NET POSITION</div>
      <div class="kpi-value ${signClass(k.commercialNet)}">${fmt(k.commercialNet)}</div>
      <div class="kpi-delta ${signClass(k.commercialNetChange)}">Δ w/w ${fmtSigned(k.commercialNetChange)} contracts</div>
      <div class="kpi-src">${k.commercialLabel} · ${inst.cot?.reportDate ?? '—'}</div>
    </div>`,
    `<div class="kpi">
      <div class="kpi-label">LARGE SPECULATORS NET POSITION</div>
      <div class="kpi-value ${signClass(k.nonCommercialNet)}">${fmt(k.nonCommercialNet)}</div>
      <div class="kpi-delta ${signClass(k.nonCommercialNetChange)}">Δ w/w ${fmtSigned(k.nonCommercialNetChange)} contracts</div>
      <div class="kpi-src">${k.nonCommercialLabel} · ${inst.cot?.reportDate ?? '—'}</div>
    </div>`,
    `<div class="kpi">
      <div class="kpi-label">TOTAL FUTURES OPEN INTEREST</div>
      <div class="kpi-value">${fmt(k.openInterest)}</div>
      <div class="kpi-delta ${signClass(k.openInterestChange)}">Δ w/w ${fmtSigned(k.openInterestChange)} contracts</div>
      <div class="kpi-src">CFTC legacy futures-only · ${inst.cot?.reportDate ?? '—'}</div>
    </div>`,
    `<div class="kpi">
      <div class="kpi-label">DAILY FUTURES VOLUME &amp; INSTITUTIONAL PARTICIPATION</div>
      <div class="kpi-value">${fmt(k.dailyVolume)}</div>
      <div class="kpi-delta">Participation ${
        k.institutionalRatio != null ? (k.institutionalRatio * 100).toFixed(1) + '%' : '—'
      } of OI · vol Δ ${fmtSigned(k.dailyVolumeDelta)}</div>
      <div class="kpi-src">Yahoo v8 daily tape · ${inst.market ? fmtTime(inst.market.updatedAt) : '—'}</div>
    </div>`,
  ];
  grid.innerHTML = cards.join('');
}

function renderBreakdown(inst: InstrumentState): void {
  const snap = inst.cot?.snapshot;
  const title = el('bdTitle');
  const table = el('cotBreakdown');
  if (!title || !table) return;
  if (!snap) {
    title.textContent = 'Category breakdown — awaiting first CFTC ingest…';
    table.innerHTML = '';
    return;
  }
  title.textContent = `Category breakdown — ${
    snap.source === 'disaggregated' ? 'Disaggregated (f_disagg)' : 'Traders in Financial Futures (TFF)'
  } · report ${snap.date}`;
  const rows = Object.entries(snap.categories)
    .map(([cat, v]) => {
      const net = v.long - v.short;
      return `<tr>
        <td>${cat}</td>
        <td>${fmt(v.long)}</td>
        <td>${fmt(v.short)}</td>
        <td class="${net >= 0 ? 'net-pos' : 'net-neg'}">${fmt(net)}</td>
      </tr>`;
    })
    .join('');
  table.innerHTML = `<table>
    <thead><tr><th>Category</th><th>Long</th><th>Short</th><th>Net</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

function renderHubMeta(inst: InstrumentState): void {
  const meta = el('hubMeta');
  if (!meta) return;
  const cot = inst.cot;
  meta.textContent = cot
    ? `CFTC ${cot.reportDate ?? '—'} · ${cot.series.length} weekly observations · ${inst.displayName}`
    : 'CFTC: awaiting bootstrap…';
}

/**
 * Inline-SVG COT structure chart. Finviz retired its static futures chart
 * images, so the same commercial-vs-speculator structure is drawn here from
 * the live CFTC series — no external image dependency.
 */
function cotSvg(rows: CotSeriesRow[], width: number, height: number, main: boolean): string {
  const pts = rows.filter(
    (r) => Number.isFinite(r.commNet) && Number.isFinite(r.nonCommNet),
  );
  if (pts.length < 2) {
    return '<div class="cot-svg-empty">Awaiting CFTC history…</div>';
  }
  const padL = main ? 62 : 8;
  const padR = main ? 10 : 8;
  const padT = main ? 14 : 12;
  const padB = main ? 24 : 10;
  const vals = pts.flatMap((r) => [r.commNet, r.nonCommNet]);
  let min = Math.min(...vals);
  let max = Math.max(...vals);
  if (min === max) { min -= 1; max += 1; }
  const span = max - min;
  const iw = width - padL - padR;
  const ih = height - padT - padB;
  const x = (i: number): number => padL + (i / (pts.length - 1)) * iw;
  const y = (v: number): number => padT + ((max - v) / span) * ih;

  const stepPath = (get: (r: CotSeriesRow) => number): string => {
    let d = `M${x(0).toFixed(1)},${y(get(pts[0])).toFixed(1)}`;
    for (let i = 1; i < pts.length; i++) {
      const yy = y(get(pts[i])).toFixed(1);
      d += `L${x(i - 1).toFixed(1)},${yy}L${x(i).toFixed(1)},${yy}`;
    }
    return d;
  };

  const zeroY = min <= 0 && max >= 0 ? y(0) : null;
  const ticks = [max, (max + min) / 2, min];
  const labels = main
    ? ticks
        .map(
          (v) =>
            `<text x="${padL - 8}" y="${(y(v) + 3).toFixed(1)}" text-anchor="end" class="fv-axis">` +
            `${esc(Math.round(v).toLocaleString('en-US'))}</text>`,
        )
        .join('')
    : '';
  const dates = main
    ? [0, Math.floor((pts.length - 1) / 2), pts.length - 1]
        .map(
          (i, k) =>
            `<text x="${x(i).toFixed(1)}" y="${height - 6}" ` +
            `text-anchor="${k === 0 ? 'start' : k === 2 ? 'end' : 'middle'}" class="fv-axis">${esc(pts[i].date)}</text>`,
        )
        .join('')
    : '';

  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Commercial versus large-speculator net positioning">
    ${zeroY == null ? '' : `<line x1="${padL}" y1="${zeroY.toFixed(1)}" x2="${width - padR}" y2="${zeroY.toFixed(1)}" class="fv-zero" />`}
    ${labels}
    <path d="${stepPath((r) => r.nonCommNet)}" fill="none" stroke="#26a69a" stroke-width="${main ? 2 : 1.5}" stroke-linejoin="round" />
    <path d="${stepPath((r) => r.commNet)}" fill="none" stroke="#ef5350" stroke-width="${main ? 2 : 1.5}" stroke-linejoin="round" />
    ${dates}
  </svg>`;
}

function renderFinviz(inst: InstrumentState): void {
  const main = el('finvizMain');
  const rows = inst.cot?.series ?? [];
  const last = rows.at(-1);
  const prev = rows.at(-2);
  const delta = last && prev ? last.commNet - prev.commNet : null;

  if (main) {
    main.innerHTML =
      `<div class="fv-head">
        <span class="fv-title">${esc(inst.finvizCode)} · ${esc(inst.displayName)} · weekly COT structure</span>
        <span class="fv-last">
          <b style="color:#ef5350">${esc(fmt(last?.commNet))}</b> commercial ·
          <b style="color:#26a69a">${esc(fmt(last?.nonCommNet))}</b> large specs
        </span>
      </div>` +
      cotSvg(rows, 1000, 300, true) +
      `<div class="fv-foot">
        Commercials (red) vs large speculators (green) · CFTC report ${esc(inst.cot?.reportDate ?? '—')} ·
        Δ commercial w/w ${esc(fmtSigned(delta))} · source: live CFTC feed
      </div>`;
  }

  const compare = el('finvizCompare');
  if (!compare || !state) return;
  const seen = new Set<string>();
  const uniq: InstrumentState[] = [];
  for (const i of state.instruments) {
    if (!seen.has(i.finvizCode)) { seen.add(i.finvizCode); uniq.push(i); }
  }
  compare.innerHTML = uniq
    .map((i) => {
      const r = i.cot?.series ?? [];
      const l = r.at(-1);
      return `<div class="finviz-thumb" data-thumb="${esc(i.finvizCode)}" title="Show ${esc(i.displayName)} in the main panel">
        <span class="thumb-label">${esc(i.finvizCode)}</span>
        <span class="thumb-val" style="color:${(l?.commNet ?? 0) >= 0 ? '#26a69a' : '#ef5350'}">${esc(fmt(l?.commNet))}</span>
        ${cotSvg(r, 320, 120, false)}
      </div>`;
    })
    .join('');

  compare.querySelectorAll<HTMLElement>('[data-thumb]').forEach((node) => {
    node.addEventListener('click', () => {
      const match = state?.instruments.find((x) => x.finvizCode === node.dataset.thumb);
      if (match) switchInstrument(match.id);
    });
  });
}

function renderInstrument(inst: InstrumentState): void {
  const label = el('liveSymbolLabel');
  if (label) label.textContent = `${inst.tvLiveSymbol} — ${inst.displayName}`;
  renderKpis(inst);
  buildCotChart(inst);
  renderBreakdown(inst);
  renderHubMeta(inst);
  renderFinviz(inst);
}

function switchInstrument(id: string): void {
  if (!state) return;
  activeId = id;
  const select = el('assetSelect') as HTMLSelectElement | null;
  if (select) select.value = id;

  const inst = current();
  if (!inst) return;
  renderInstrument(inst);
  if (chartEngine === 'tradingview') renderTradingView();
  else if (chartEngine === 'fallback') void loadLiveFallbackData();
  else if (chartEngine === 'strategy') void loadStrategyRun();
  if (hubStarted) void refreshHubChart(true);
}

/* ------------------------------------------------------------------ */
/* Polling (60-second silent auto-sync, cache-busted)                  */
/* ------------------------------------------------------------------ */

async function poll(): Promise<void> {
  if (polling) return;
  polling = true;
  try {
    const res = await fetch(`${API_BASE}/api/terminal/state?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const next = (await res.json()) as TerminalState;
    const first = !state;
    state = next;
    if (first) {
      renderPills();
      renderInstrument(current() ?? next.instruments[0]);
      renderSyncBadge();
      if (chartEngine === 'fallback') void loadLiveFallbackData();
    } else {
      // Silent in-place refresh: KPIs, chart data, badges, charts.
      renderSyncBadge();
      const inst = current();
      if (inst) {
        renderKpis(inst);
        updateCotChartData(inst);
        renderBreakdown(inst);
        renderHubMeta(inst);
        renderFinviz(inst);
        if (chartEngine === 'fallback') void loadLiveFallbackData();
      }
      if (hubStarted) void refreshHubChart();
    }
  } catch {
    // Keep the last known state; the next cycle retries automatically.
    if (!state) {
      const badge = el('syncBadge');
      if (badge) badge.textContent = 'Backend not reachable yet — automated retry in 60s…';
    }
  } finally {
    polling = false;
  }
}

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

/** Run one init block; a single failure must never abort the whole app. */
function guard(name: string, fn: () => void): void {
  try {
    fn();
  } catch (e) {
    console.warn(`[terminal] ${name} init skipped:`, e);
  }
}

export function initTerminal(): void {
  // Chart-type controls (TradingView embed + Basic engine).
  guard('chart-type', () => {
    $('chartTypeBtns').querySelectorAll<HTMLButtonElement>('button').forEach((b) => {
      b.addEventListener('click', () => {
        chartType = b.dataset.type ?? '1';
        document.querySelectorAll('#chartTypeBtns button').forEach((x) => {
          const on = x === b;
          x.classList.toggle('active', on);
          x.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        if (chartEngine === 'tradingview') {
          renderTradingView();
        } else if (chartEngine === 'fallback') {
          buildLiveFallbackChart();
          void loadLiveFallbackData();
        }
      });
    });
  });

  // Timeframe controls.
  guard('timeframe', () => {
    $('timeframeBtns').querySelectorAll<HTMLButtonElement>('button').forEach((b) => {
      b.addEventListener('click', () => {
        timeframe = b.dataset.tf ?? '15';
        document.querySelectorAll('#timeframeBtns button').forEach((x) => {
          const on = x === b;
          x.classList.toggle('active', on);
          x.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        if (chartEngine === 'tradingview') {
          renderTradingView();
        } else if (chartEngine === 'fallback') {
          void loadLiveFallbackData();
        }
      });
    });
  });

  // Chart engine switch (TradingView tools ↔ guaranteed Basic chart ↔ owner strategy).
  guard('engine', () => {
    $('engineBtns').querySelectorAll<HTMLButtonElement>('button').forEach((b) => {
      b.addEventListener('click', () => {
        const engine = b.dataset.engine;
        if (engine === 'fallback') {
          activateFallbackChart('manual switch');
        } else if (engine === 'strategy') {
          if (activeStrategy) void activateStrategy(activeStrategy.strategyId);
          else renderStrategyPlaceholder('Choose an owner strategy from the menu above.');
        } else {
          renderTradingView();
        }
      });
    });
  });

  // Owner strategy picker. The list is tier-filtered by the server.
  guard('strategy-select', () => {
    const select = el('strategySelect') as HTMLSelectElement | null;
    select?.addEventListener('change', () => {
      if (select.value) void activateStrategy(select.value);
    });
  });

  // TradingView timezone + indicator presets (TradingView engine only).
  guard('tv-settings', () => {
    const tz = el('tvTimezone') as HTMLSelectElement | null;
    tz?.addEventListener('change', () => {
      tvTimezone = tz.value || 'Etc/UTC';
      if (chartEngine === 'tradingview') renderTradingView();
    });
    const studies = el('tvStudies') as HTMLSelectElement | null;
    studies?.addEventListener('change', () => {
      tvStudyPreset = studies.value || 'none';
      if (chartEngine === 'tradingview') renderTradingView();
    });
  });

  // Tab 2 series toggles (price / COT / open interest).
  guard('hub-series', () => {
    $('hubSeriesBtns').querySelectorAll<HTMLButtonElement>('button').forEach((b) => {
      b.addEventListener('click', () => {
        const key = b.dataset.series as 'price' | 'cot' | 'oi';
        if (!(key in hubShow)) return;
        hubShow[key] = !hubShow[key];
        b.classList.toggle('active', hubShow[key]);
        applyHubVisibility();
      });
    });
  });

  // Quick-access anchors — jump without scrolling hunting, and open the
  // cross-asset tab before jumping to it.
  guard('quick-nav', () => {
    document.querySelectorAll<HTMLAnchorElement>('.tq-link[href^="#"]').forEach((a) => {
      a.addEventListener('click', (e) => {
        const id = (a.getAttribute('href') ?? '').slice(1);
        if (!id) return;
        if (id === 'cross-asset') activateHubTab('finviz');
        const target = el(id);
        if (!target) return;
        e.preventDefault();
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        history.replaceState(null, '', `#${id}`);
      });
    });
  });

  // COT render-mode switcher.
  guard('cot-mode', () => {
    $('cotModeBtns').querySelectorAll<HTMLButtonElement>('button').forEach((b) => {
      b.addEventListener('click', () => {
        cotMode = (b.dataset.mode ?? 'candles') as 'candles' | 'histo' | 'line';
        document.querySelectorAll('#cotModeBtns button').forEach((x) => x.classList.toggle('active', x === b));
        const inst = current();
        if (inst) buildCotChart(inst);
      });
    });
  });

  // Hub tabs.
  guard('hub-tabs', () => {
    $('hubTabs').querySelectorAll<HTMLButtonElement>('button').forEach((b) => {
      b.addEventListener('click', () => activateHubTab(b.dataset.tab ?? 'cftc'));
    });
  });

  // Live price chart + automated state polling. No manual refresh anywhere.
  const wantsStrategy = new URLSearchParams(location.search).has('strategy');
  guard('live-chart', () => {
    if (!wantsStrategy) renderTradingView();
  });
  guard('owner-strategies', () => {
    void loadOwnerStrategies();
  });
  guard('poll', () => {
    void poll();
    window.setInterval(() => void poll(), POLL_INTERVAL_MS);
  });
}

/** Switch the macro hub tab, keeping ARIA state and lazy widgets in sync. */
function activateHubTab(tab: string): void {
  document.querySelectorAll<HTMLButtonElement>('#hubTabs button').forEach((b) => {
    const active = b.dataset.tab === tab;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', String(active));
  });
  (['cftc', 'tvcot', 'finviz'] as const).forEach((t) => {
    const panel = el('tab-' + t);
    if (panel) panel.hidden = t !== tab;
  });
  if (tab === 'tvcot') {
    if (hubStarted) void refreshHubChart();
    else initHubChart();
  }
}
