/**
 * /floor — explorable Vaelor trading floor.
 *
 * Mounts the pan/zoom world, station detail panel, minimap, keyboard controls
 * and the single live XAU/USD fetch shared by the Gold Desk card, the HUD
 * ticker and the open detail panel. Idempotent: a second call is a no-op.
 */

interface StationSignal {
  k: string;
  v: string;
}

interface StationInfo {
  id: string;
  zone: string;
  title: string;
  kicker: string;
  summary: string;
  signals: StationSignal[];
  href: string;
  linkLabel: string;
}

interface GoldState {
  status: 'idle' | 'loading' | 'ok' | 'error';
  price: number | null;
  change: number | null;
}

interface StationRef {
  id: string;
  el: HTMLButtonElement;
  x: number;
  y: number;
}

const WORLD_W = 2400;
const WORLD_H = 1500;
const MAX_SCALE = 2.4;
const MIN_FIT_SCALE = 0.38;
const MAX_FIT_SCALE = 1.2;
const FIT_PADDING = 1.08;
const FOCUSED_START_MAX = 700;
const SHEET_MAX = 760;
const MIN_VISIBLE_FRACTION = 0.3;
const PAN_STEP = 60;
const PAN_STEP_FAST = 180;
const GOLD_PATH = '/api/chart?id=gold&range=5d&interval=1h';
const GOLD_SIGNAL_KEY = 'xau-usd-price';
const PANEL_DESKTOP_MIN = 761;

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

function signalKey(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function isStationInfo(value: unknown): value is StationInfo {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === 'string' &&
    typeof v.zone === 'string' &&
    typeof v.title === 'string' &&
    typeof v.kicker === 'string' &&
    typeof v.summary === 'string' &&
    Array.isArray(v.signals) &&
    typeof v.href === 'string' &&
    typeof v.linkLabel === 'string'
  );
}

export function mountFloor(): void {
  const root = document.querySelector<HTMLElement>('[data-floor]');
  if (!root || root.dataset.floorMounted === 'true') return;

  const viewport = root.querySelector<HTMLElement>('[data-floor-viewport]');
  const world = root.querySelector<HTMLElement>('[data-floor-world]');
  const panel = root.querySelector<HTMLElement>('[data-floor-panel]');
  const panelClose = root.querySelector<HTMLButtonElement>('[data-panel-close]');
  const panelZone = root.querySelector<HTMLElement>('[data-panel-zone]');
  const panelTitle = root.querySelector<HTMLElement>('[data-panel-title]');
  const panelKicker = root.querySelector<HTMLElement>('[data-panel-kicker]');
  const panelSummary = root.querySelector<HTMLElement>('[data-panel-summary]');
  const panelSignals = root.querySelector<HTMLElement>('[data-panel-signals]');
  const panelLink = root.querySelector<HTMLAnchorElement>('[data-panel-link]');
  const panelLinkLabel = root.querySelector<HTMLElement>('[data-panel-link-label]');
  const panelIndex = root.querySelector<HTMLElement>('[data-panel-index]');
  if (
    !viewport ||
    !world ||
    !panel ||
    !panelClose ||
    !panelZone ||
    !panelTitle ||
    !panelKicker ||
    !panelSummary ||
    !panelSignals ||
    !panelLink ||
    !panelLinkLabel ||
    !panelIndex
  ) {
    return;
  }

  root.dataset.floorMounted = 'true';

  /* ------------------------------------------------------------------ */
  /* Element references                                                 */
  /* ------------------------------------------------------------------ */

  const stationEls = Array.from(root.querySelectorAll<HTMLButtonElement>('.floor-station'));
  const stationRefs: StationRef[] = [];
  for (const el of stationEls) {
    const id = el.dataset.station ?? '';
    if (!id) continue;
    const x = Number.parseFloat(el.style.getPropertyValue('--x'));
    const y = Number.parseFloat(el.style.getPropertyValue('--y'));
    stationRefs.push({ id, el, x: Number.isFinite(x) ? x : 0, y: Number.isFinite(y) ? y : 0 });
  }
  const conduitEls = Array.from(root.querySelectorAll<SVGGElement>('.floor-conduit'));
  const markEls = Array.from(root.querySelectorAll<SVGGElement>('.floor-mark'));
  const minimap = root.querySelector<HTMLButtonElement>('[data-floor-minimap]');
  const minimapSvg = minimap?.querySelector<SVGSVGElement>('svg') ?? null;
  const minimapView = minimap?.querySelector<SVGRectElement>('[data-minimap-view]') ?? null;
  const minimapDots = minimap ? Array.from(minimap.querySelectorAll<SVGCircleElement>('[data-dot]')) : [];
  const zoomInBtn = root.querySelector<HTMLButtonElement>('[data-floor-zoom="in"]');
  const zoomOutBtn = root.querySelector<HTMLButtonElement>('[data-floor-zoom="out"]');
  const fitBtn = root.querySelector<HTMLButtonElement>('[data-floor-fit]');
  const goldChip = root.querySelector<HTMLElement>('[data-gold-chip]');
  const goldChipText = root.querySelector<HTMLElement>('[data-gold-chip-text]');
  const ticker = root.querySelector<HTMLElement>('[data-floor-ticker]');
  const tickerPrice = root.querySelector<HTMLElement>('[data-ticker-price]');
  const tickerChange = root.querySelector<HTMLElement>('[data-ticker-change]');

  /* ------------------------------------------------------------------ */
  /* Data island                                                        */
  /* ------------------------------------------------------------------ */

  const infoById = new Map<string, StationInfo>();
  const island = root.querySelector<HTMLScriptElement>('#floorStations');
  if (island?.textContent) {
    try {
      const parsed: unknown = JSON.parse(island.textContent);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (isStationInfo(item)) infoById.set(item.id, item);
        }
      }
    } catch {
      /* malformed island: stations stay visible, panel stays inert */
    }
  }

  /* ------------------------------------------------------------------ */
  /* Motion preference                                                  */
  /* ------------------------------------------------------------------ */

  const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  let reduceMotion = motionQuery.matches;
  const onMotionChange = (event: MediaQueryListEvent): void => {
    reduceMotion = event.matches;
  };
  if (typeof motionQuery.addEventListener === 'function') {
    motionQuery.addEventListener('change', onMotionChange);
  }

  /* ------------------------------------------------------------------ */
  /* View state                                                         */
  /* ------------------------------------------------------------------ */

  let stageW = 1;
  let stageH = 1;
  let tx = 0;
  let ty = 0;
  let scale = 1;
  let fitScale = 0.6;
  let minScale = 0.45;
  let userMoved = false;
  let activeId: string | null = null;
  let opener: HTMLElement | null = null;
  let goldRow: HTMLElement | null = null;
  let animId = 0;
  let applyQueued = false;

  function refreshStage(): void {
    const rect = viewport.getBoundingClientRect();
    stageW = Math.max(1, rect.width);
    stageH = Math.max(1, rect.height);
  }

  /** Clamp a pan so at least ~30% of the world stays inside the stage. */
  function clampPanFor(x: number, y: number, s: number): [number, number] {
    const worldW = WORLD_W * s;
    const worldH = WORLD_H * s;
    const visX = Math.min(worldW, stageW) * MIN_VISIBLE_FRACTION;
    const visY = Math.min(worldH, stageH) * MIN_VISIBLE_FRACTION;
    return [clamp(x, visX - worldW, stageW - visX), clamp(y, visY - worldH, stageH - visY)];
  }

  function updateMinimapView(): void {
    if (!minimapView) return;
    const x0 = clamp(-tx / scale, 0, WORLD_W);
    const y0 = clamp(-ty / scale, 0, WORLD_H);
    const x1 = clamp((stageW - tx) / scale, 0, WORLD_W);
    const y1 = clamp((stageH - ty) / scale, 0, WORLD_H);
    const w = Math.max(30, x1 - x0);
    const h = Math.max(30, y1 - y0);
    minimapView.setAttribute('x', clamp(x0, 0, WORLD_W - w).toFixed(0));
    minimapView.setAttribute('y', clamp(y0, 0, WORLD_H - h).toFixed(0));
    minimapView.setAttribute('width', w.toFixed(0));
    minimapView.setAttribute('height', h.toFixed(0));
  }

  function applyTransform(): void {
    world.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
    updateMinimapView();
  }

  function scheduleApply(): void {
    if (applyQueued) return;
    applyQueued = true;
    requestAnimationFrame(() => {
      applyQueued = false;
      applyTransform();
    });
  }

  function cancelAnim(): void {
    if (animId) {
      cancelAnimationFrame(animId);
      animId = 0;
    }
  }

  function animateTo(nx: number, ny: number, ns: number, ms: number): void {
    cancelAnim();
    const [cx, cy] = clampPanFor(nx, ny, ns);
    if (reduceMotion || ms <= 0) {
      tx = cx;
      ty = cy;
      scale = ns;
      applyTransform();
      return;
    }
    const sx = tx;
    const sy = ty;
    const ss = scale;
    const t0 = performance.now();
    const step = (now: number): void => {
      const p = clamp((now - t0) / ms, 0, 1);
      const e = 1 - Math.pow(1 - p, 3);
      tx = sx + (cx - sx) * e;
      ty = sy + (cy - sy) * e;
      scale = ss + (ns - ss) * e;
      applyTransform();
      if (p < 1) {
        animId = requestAnimationFrame(step);
      } else {
        animId = 0;
        tx = cx;
        ty = cy;
        scale = ns;
        applyTransform();
      }
    };
    animId = requestAnimationFrame(step);
  }

  /** Fit target: whole floor on desktop, focused central cluster on phones. */
  function computeFit(): { scale: number; tx: number; ty: number } {
    const raw = Math.min(stageW / WORLD_W, stageH / WORLD_H) * FIT_PADDING;
    fitScale = clamp(raw, MIN_FIT_SCALE, MAX_FIT_SCALE);
    minScale = Math.max(0.2, fitScale * 0.75);
    if (stageW <= FOCUSED_START_MAX) {
      const s = clamp(fitScale * 1.55, 0.48, 0.54);
      return { scale: s, tx: stageW / 2 - 1090 * s, ty: stageH / 2 - 720 * s };
    }
    const s = fitScale;
    const offsetY = Math.min(16, stageH * 0.02);
    return { scale: s, tx: stageW / 2 - 1200 * s, ty: stageH / 2 - 750 * s + offsetY };
  }

  function applyFit(animate: boolean): void {
    refreshStage();
    const target = computeFit();
    userMoved = false;
    if (animate && !reduceMotion) {
      animateTo(target.tx, target.ty, target.scale, 460);
    } else {
      cancelAnim();
      const [cx, cy] = clampPanFor(target.tx, target.ty, target.scale);
      tx = cx;
      ty = cy;
      scale = target.scale;
      applyTransform();
    }
  }

  function panelOffset(): number {
    if (!activeId || stageW < PANEL_DESKTOP_MIN) return 0;
    return panel.getBoundingClientRect().width + 18;
  }

  function visibleCenter(): [number, number] {
    const offset = panelOffset();
    return [Math.max(140, (stageW - offset) / 2), stageH / 2];
  }

  /* ------------------------------------------------------------------ */
  /* Zoom / pan primitives                                              */
  /* ------------------------------------------------------------------ */

  function zoomAt(px: number, py: number, factor: number, animate: boolean): void {
    const nextScale = clamp(scale * factor, minScale, MAX_SCALE);
    if (Math.abs(nextScale - scale) < 0.0005) return;
    const worldX = (px - tx) / scale;
    const worldY = (py - ty) / scale;
    const nx = px - worldX * nextScale;
    const ny = py - worldY * nextScale;
    userMoved = true;
    if (animate) {
      animateTo(nx, ny, nextScale, 240);
    } else {
      cancelAnim();
      const [cx, cy] = clampPanFor(nx, ny, nextScale);
      tx = cx;
      ty = cy;
      scale = nextScale;
      scheduleApply();
    }
  }

  function zoomFromCenter(factor: number): void {
    refreshStage();
    const [cx, cy] = visibleCenter();
    zoomAt(cx, cy, factor, true);
  }

  function panBy(dx: number, dy: number, animate: boolean): void {
    const [cx, cy] = clampPanFor(tx + dx, ty + dy, scale);
    userMoved = true;
    if (animate) {
      animateTo(cx, cy, scale, 150);
    } else {
      cancelAnim();
      tx = cx;
      ty = cy;
      scheduleApply();
    }
  }

  function onWheel(event: WheelEvent): void {
    event.preventDefault();
    let dy = event.deltaY;
    if (event.deltaMode === 1) dy *= 16;
    else if (event.deltaMode === 2) dy *= 400;
    dy = clamp(dy, -260, 260);
    const rect = viewport.getBoundingClientRect();
    const factor = Math.exp(-dy * 0.0015);
    zoomAt(event.clientX - rect.left, event.clientY - rect.top, factor, false);
  }

  /* ------------------------------------------------------------------ */
  /* Drag pan + pinch zoom                                              */
  /* ------------------------------------------------------------------ */

  interface PointerSample {
    x: number;
    y: number;
  }

  interface DragStart {
    x: number;
    y: number;
    tx: number;
    ty: number;
    moved: boolean;
  }

  interface PinchStart {
    dist: number;
    scale: number;
    tx: number;
    ty: number;
    midX: number;
    midY: number;
  }

  const pointers = new Map<number, PointerSample>();
  let dragStart: DragStart | null = null;
  let pinchStart: PinchStart | null = null;
  let rectLeft = 0;
  let rectTop = 0;
  let suppressClick = false;

  function beginPinch(): void {
    const pts = Array.from(pointers.values());
    if (pts.length < 2) return;
    const a = pts[0] as PointerSample;
    const b = pts[1] as PointerSample;
    pinchStart = {
      dist: Math.hypot(b.x - a.x, b.y - a.y) || 1,
      scale,
      tx,
      ty,
      midX: (a.x + b.x) / 2 - rectLeft,
      midY: (a.y + b.y) / 2 - rectTop,
    };
  }

  function onPointerDown(event: PointerEvent): void {
    const target = event.target as Element | null;
    if (target?.closest('button, a, .floor-panel, .floor-hud, .floor-controls, .floor-minimap')) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;

    cancelAnim();
    const rect = viewport.getBoundingClientRect();
    rectLeft = rect.left;
    rectTop = rect.top;
    refreshStage();

    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    try {
      viewport.setPointerCapture(event.pointerId);
    } catch {
      /* pointer capture can fail for synthetic pointers */
    }

    if (pointers.size === 1) {
      dragStart = { x: event.clientX, y: event.clientY, tx, ty, moved: false };
      pinchStart = null;
      suppressClick = false;
    } else if (pointers.size === 2) {
      beginPinch();
      suppressClick = true;
    }
    viewport.classList.add('is-dragging');
  }

  function onPointerMove(event: PointerEvent): void {
    const sample = pointers.get(event.pointerId);
    if (!sample) return;
    sample.x = event.clientX;
    sample.y = event.clientY;

    if (pointers.size >= 2 && pinchStart) {
      const pts = Array.from(pointers.values());
      const a = pts[0] as PointerSample;
      const b = pts[1] as PointerSample;
      const dist = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const midX = (a.x + b.x) / 2 - rectLeft;
      const midY = (a.y + b.y) / 2 - rectTop;
      const nextScale = clamp(pinchStart.scale * (dist / pinchStart.dist), minScale, MAX_SCALE);
      const worldX = (pinchStart.midX - pinchStart.tx) / pinchStart.scale;
      const worldY = (pinchStart.midY - pinchStart.ty) / pinchStart.scale;
      const [cx, cy] = clampPanFor(midX - worldX * nextScale, midY - worldY * nextScale, nextScale);
      scale = nextScale;
      tx = cx;
      ty = cy;
      userMoved = true;
      suppressClick = true;
      scheduleApply();
      return;
    }

    if (!dragStart) return;
    const dx = event.clientX - dragStart.x;
    const dy = event.clientY - dragStart.y;
    if (!dragStart.moved && Math.hypot(dx, dy) > 4) {
      dragStart.moved = true;
      viewport.classList.add('is-dragging');
    }
    if (!dragStart.moved) return;
    const [cx, cy] = clampPanFor(dragStart.tx + dx, dragStart.ty + dy, scale);
    tx = cx;
    ty = cy;
    userMoved = true;
    suppressClick = true;
    scheduleApply();
  }

  function onPointerEnd(event: PointerEvent): void {
    if (!pointers.has(event.pointerId)) return;
    pointers.delete(event.pointerId);
    try {
      if (viewport.hasPointerCapture(event.pointerId)) viewport.releasePointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }

    if (pointers.size === 1) {
      pinchStart = null;
      const remaining = Array.from(pointers.values())[0] as PointerSample;
      dragStart = { x: remaining.x, y: remaining.y, tx, ty, moved: true };
      suppressClick = true;
    } else if (pointers.size === 0) {
      dragStart = null;
      pinchStart = null;
      viewport.classList.remove('is-dragging');
      if (suppressClick) {
        window.setTimeout(() => {
          suppressClick = false;
        }, 80);
      }
    }
  }

  function onViewportClick(event: MouseEvent): void {
    const target = event.target as Element | null;
    if (target?.closest('button, a, .floor-hud, .floor-panel, .floor-minimap')) return;
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    if (activeId) {
      // Focus the stage first so the dialog never hides around a focused child.
      viewport.focus({ preventScroll: true });
      closePanel(false);
    }
  }

  viewport.addEventListener('wheel', onWheel, { passive: false });
  viewport.addEventListener('pointerdown', onPointerDown);
  viewport.addEventListener('pointermove', onPointerMove);
  viewport.addEventListener('pointerup', onPointerEnd);
  viewport.addEventListener('pointercancel', onPointerEnd);
  viewport.addEventListener('lostpointercapture', onPointerEnd);
  viewport.addEventListener('click', onViewportClick);
  viewport.addEventListener(
    'scroll',
    () => {
      if (viewport.scrollLeft !== 0 || viewport.scrollTop !== 0) {
        viewport.scrollLeft = 0;
        viewport.scrollTop = 0;
      }
    },
    { passive: true },
  );

  /* ------------------------------------------------------------------ */
  /* Keyboard controls                                                  */
  /* ------------------------------------------------------------------ */

  function onFloorKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    const target = event.target as Element | null;
    if (target?.closest('.floor-panel')) return;
    if (
      target instanceof HTMLElement &&
      (target.isContentEditable || target.closest('input, textarea, select, [contenteditable="true"]'))
    ) {
      return;
    }

    const step = event.shiftKey ? PAN_STEP_FAST : PAN_STEP;
    let handled = true;
    switch (event.key) {
      case 'ArrowLeft':
        panBy(step, 0, true);
        break;
      case 'ArrowRight':
        panBy(-step, 0, true);
        break;
      case 'ArrowUp':
        panBy(0, step, true);
        break;
      case 'ArrowDown':
        panBy(0, -step, true);
        break;
      case '+':
      case '=':
      case 'Add':
        zoomFromCenter(1.25);
        break;
      case '-':
      case '_':
      case 'Subtract':
        zoomFromCenter(0.8);
        break;
      case '0':
      case 'Home':
        applyFit(true);
        break;
      default:
        handled = false;
    }
    if (handled) event.preventDefault();
  }

  root.addEventListener('keydown', onFloorKeydown);

  zoomInBtn?.addEventListener('click', () => zoomFromCenter(1.25));
  zoomOutBtn?.addEventListener('click', () => zoomFromCenter(0.8));
  fitBtn?.addEventListener('click', () => applyFit(true));

  /* ------------------------------------------------------------------ */
  /* Minimap                                                            */
  /* ------------------------------------------------------------------ */

  function recenterToWorld(worldX: number, worldY: number, animate: boolean): void {
    refreshStage();
    const nx = stageW / 2 - worldX * scale;
    const ny = stageH / 2 - worldY * scale;
    userMoved = true;
    if (animate) {
      animateTo(nx, ny, scale, 280);
    } else {
      cancelAnim();
      const [cx, cy] = clampPanFor(nx, ny, scale);
      tx = cx;
      ty = cy;
      scheduleApply();
    }
  }

  function minimapPick(event: PointerEvent | MouseEvent): { x: number; y: number } | null {
    if (!minimapSvg) return null;
    const rect = minimapSvg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: clamp((event.clientX - rect.left) / rect.width, 0, 1) * WORLD_W,
      y: clamp((event.clientY - rect.top) / rect.height, 0, 1) * WORLD_H,
    };
  }

  if (minimap) {
    let miniDrag = false;
    minimap.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      const pick = minimapPick(event);
      if (!pick) return;
      miniDrag = true;
      try {
        minimap.setPointerCapture(event.pointerId);
      } catch {
        /* ignore */
      }
      recenterToWorld(pick.x, pick.y, false);
    });
    minimap.addEventListener('pointermove', (event) => {
      if (!miniDrag) return;
      const pick = minimapPick(event);
      if (pick) recenterToWorld(pick.x, pick.y, false);
    });
    const endMiniDrag = (event: PointerEvent): void => {
      if (!miniDrag) return;
      miniDrag = false;
      try {
        if (minimap.hasPointerCapture(event.pointerId)) minimap.releasePointerCapture(event.pointerId);
      } catch {
        /* ignore */
      }
    };
    minimap.addEventListener('pointerup', endMiniDrag);
    minimap.addEventListener('pointercancel', endMiniDrag);
    minimap.addEventListener('click', (event) => {
      // Keyboard activation (Enter / Space) reports detail 0: jump to the floor centre.
      if (event.detail === 0) recenterToWorld(WORLD_W / 2, WORLD_H / 2 - 20, true);
    });
  }

  /* ------------------------------------------------------------------ */
  /* Detail panel                                                       */
  /* ------------------------------------------------------------------ */

  function applyGoldToRow(row: HTMLElement | null): void {
    if (!row) return;
    const dd = row.querySelector('dd');
    if (!dd) return;
    if (goldState.status === 'ok' && goldState.price !== null) {
      row.dataset.state = (goldState.change ?? 0) >= 0 ? 'up' : 'down';
      dd.textContent = `${formatPrice(goldState.price)} (${formatSigned(goldState.change ?? 0)} 5D)`;
    } else if (goldState.status === 'error') {
      row.dataset.state = 'error';
      dd.textContent = 'Live feed offline';
    } else {
      delete row.dataset.state;
      dd.textContent = 'Connecting…';
    }
  }

  function fillPanel(info: StationInfo): void {
    const idx = stationRefs.findIndex((ref) => ref.id === info.id);
    const position = idx >= 0 ? idx + 1 : 1;
    const total = Math.max(1, stationRefs.length);

    panelZone.textContent = `${info.zone} · Station ${String(position).padStart(2, '0')}`;
    panelTitle.textContent = info.title;
    panelKicker.textContent = info.kicker;
    panelSummary.textContent = info.summary;
    panelIndex.textContent = `· ${String(position).padStart(2, '0')} / ${String(total).padStart(2, '0')}`;

    panelSignals.textContent = '';
    goldRow = null;
    const fragment = document.createDocumentFragment();
    for (const raw of info.signals) {
      const key = typeof raw?.k === 'string' ? raw.k : '';
      const value = typeof raw?.v === 'string' ? raw.v : '';
      if (!key) continue;
      const row = document.createElement('div');
      row.className = 'floor-signal-row';
      row.dataset.signal = signalKey(key);
      const dt = document.createElement('dt');
      dt.textContent = key;
      const dd = document.createElement('dd');
      dd.textContent = value;
      row.append(dt, dd);
      if (info.id === 'gold-desk' && row.dataset.signal === GOLD_SIGNAL_KEY) {
        row.dataset.live = 'true';
        goldRow = row;
      }
      fragment.appendChild(row);
    }
    panelSignals.appendChild(fragment);
    if (goldRow) applyGoldToRow(goldRow);

    panelLink.setAttribute('href', info.href);
    panelLinkLabel.textContent = info.linkLabel;
  }

  function setActiveVisuals(id: string | null): void {
    for (const ref of stationRefs) {
      const on = ref.id === id;
      ref.el.classList.toggle('is-open', on);
      ref.el.setAttribute('aria-expanded', on ? 'true' : 'false');
    }
    for (const conduit of conduitEls) {
      const on = id !== null && (conduit.dataset.from === id || conduit.dataset.to === id);
      conduit.classList.toggle('is-active', on);
    }
    for (const mark of markEls) {
      mark.classList.toggle('is-active', id !== null && mark.dataset.mark === id);
    }
    for (const dot of minimapDots) {
      dot.classList.toggle('is-active', id !== null && dot.dataset.dot === id);
    }
  }

  function openStation(id: string, trigger: HTMLElement | null): void {
    const info = infoById.get(id);
    if (!info) return;
    activeId = id;
    if (trigger) opener = trigger;
    setActiveVisuals(id);
    fillPanel(info);
    panel.setAttribute('aria-hidden', 'false');
    panel.classList.add('is-open');
    panelClose.focus({ preventScroll: true });
  }

  function closePanel(restoreFocus: boolean): void {
    if (!activeId) return;
    const openerEl = opener;
    activeId = null;
    opener = null;
    // Move focus out of the dialog before it becomes aria-hidden / inert.
    if (restoreFocus && openerEl && document.contains(openerEl)) {
      openerEl.focus({ preventScroll: true });
    }
    panel.classList.remove('is-open');
    panel.setAttribute('aria-hidden', 'true');
    setActiveVisuals(null);
  }

  panelClose.addEventListener('click', () => closePanel(true));

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && activeId) {
      event.preventDefault();
      closePanel(true);
    }
  });

  /**
   * Keyboard focus can land on a station that has been panned out of view.
   * Bring it back into the safe area (leaving the panel's column clear on desktop).
   */
  function revealStation(ref: StationRef): void {
    const sx = tx + ref.x * scale;
    const sy = ty + ref.y * scale;
    const narrow = stageW <= SHEET_MAX;
    const rightBound = stageW - panelOffset();
    // On phones the title sits at the top and the open panel rises from the bottom.
    const sheetOpen = activeId !== null && narrow;
    const usableTop = narrow ? 170 : 92;
    const usableBottom = sheetOpen ? stageH * 0.36 - 12 : stageH - 84;
    const safeLeft = 64;
    const safeRight = Math.max(safeLeft + 120, rightBound - 64);
    if (sx >= safeLeft && sx <= safeRight && sy >= usableTop && sy <= usableBottom) return;

    const cx = Math.min(stageW, rightBound) / 2;
    const cy = Math.max(usableTop, (usableTop + usableBottom) / 2);
    const nx = cx - ref.x * scale;
    const ny = cy - ref.y * scale;
    userMoved = true;
    cancelAnim();
    if (reduceMotion) {
      const [px, py] = clampPanFor(nx, ny, scale);
      tx = px;
      ty = py;
      applyTransform();
    } else {
      animateTo(nx, ny, scale, 320);
    }
  }

  for (const ref of stationRefs) {
    ref.el.addEventListener('click', (event) => {
      event.stopPropagation();
      if (suppressClick) return;
      if (activeId === ref.id) {
        closePanel(true);
      } else {
        openStation(ref.id, ref.el);
      }
    });
    ref.el.addEventListener('focus', () => {
      revealStation(ref);
    });
  }

  /* ------------------------------------------------------------------ */
  /* Live XAU/USD feed (single fetch, shared by card / ticker / panel)   */
  /* ------------------------------------------------------------------ */

  const goldState: GoldState = { status: 'idle', price: null, change: null };
  const priceFormatter = new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  function formatPrice(value: number): string {
    return priceFormatter.format(value);
  }

  function formatSigned(change: number): string {
    return `${change >= 0 ? '+' : '-'}${Math.abs(change).toFixed(2)}%`;
  }

  function renderGold(): void {
    const ok = goldState.status === 'ok' && goldState.price !== null;
    const dir = (goldState.change ?? 0) >= 0 ? 'up' : 'down';

    if (goldChip && goldChipText) {
      if (ok && goldState.price !== null) {
        goldChip.dataset.state = dir;
        goldChipText.textContent = `XAU ${formatPrice(goldState.price)} · ${formatSigned(goldState.change ?? 0)} 5D`;
      } else if (goldState.status === 'error') {
        goldChip.dataset.state = 'error';
        goldChipText.textContent = 'XAU/USD · live feed offline';
      }
    }

    if (ticker) {
      if (ok && goldState.price !== null) {
        ticker.dataset.state = dir;
        if (tickerPrice) tickerPrice.textContent = formatPrice(goldState.price);
        if (tickerChange) tickerChange.textContent = `${formatSigned(goldState.change ?? 0)} 5D`;
      } else if (goldState.status === 'error') {
        ticker.dataset.state = 'error';
        if (tickerPrice) tickerPrice.textContent = 'Feed offline';
        if (tickerChange) tickerChange.textContent = '5D spot';
      }
    }

    applyGoldToRow(goldRow);
  }

  function loadGold(): void {
    if (goldState.status !== 'idle') return;
    goldState.status = 'loading';
    const apiBase = (root?.dataset.api ?? '').replace(/\/+$/, '');
    const url = `${apiBase}${GOLD_PATH}&t=${Date.now()}`;
    const init: RequestInit = { cache: 'no-store' };
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      init.signal = AbortSignal.timeout(6000);
    }

    fetch(url, init)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<{ bars?: Array<{ close?: unknown }> }>;
      })
      .then((data) => {
        const bars = Array.isArray(data?.bars) ? data.bars : [];
        const closes: number[] = [];
        for (const bar of bars) {
          const close = Number(bar?.close);
          if (Number.isFinite(close) && close > 0) closes.push(close);
        }
        if (closes.length < 2) throw new Error('No chart bars');
        const first = closes[0] as number;
        const last = closes[closes.length - 1] as number;
        goldState.status = 'ok';
        goldState.price = last;
        goldState.change = ((last - first) / first) * 100;
        renderGold();
      })
      .catch(() => {
        goldState.status = 'error';
        goldState.price = null;
        goldState.change = null;
        renderGold();
      });
  }

  /* ------------------------------------------------------------------ */
  /* Resize + boot                                                      */
  /* ------------------------------------------------------------------ */

  let resizeQueued = false;
  function onResize(): void {
    if (resizeQueued) return;
    resizeQueued = true;
    requestAnimationFrame(() => {
      resizeQueued = false;
      const oldW = stageW;
      const oldH = stageH;
      const centerX = (oldW / 2 - tx) / scale;
      const centerY = (oldH / 2 - ty) / scale;
      refreshStage();
      if (!userMoved) {
        applyFit(false);
        return;
      }
      computeFit();
      scale = clamp(scale, minScale, MAX_SCALE);
      const [cx, cy] = clampPanFor(stageW / 2 - centerX * scale, stageH / 2 - centerY * scale, scale);
      cancelAnim();
      tx = cx;
      ty = cy;
      applyTransform();
    });
  }

  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(onResize);
    observer.observe(viewport);
  } else {
    window.addEventListener('resize', onResize, { passive: true });
  }

  closePanel(false);
  applyFit(false);
  loadGold();
}
