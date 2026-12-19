/**
 * Magnetic buttons: a cursor-following micro-interaction for action controls
 * across the site.
 *
 * - Event-delegated, so buttons rendered later (owner console, member tabs,
 *   execution desk) work without re-binding.
 * - Fine pointer only: disabled on touch and when the user prefers reduced
 *   motion (re-evaluated live if the media query changes).
 * - Drives the standalone CSS `translate` property, which composes with the
 *   existing hover `transform: translateY(-1px)` rules instead of fighting
 *   them. A damped spring gives the pull a slightly springy feel and a
 *   magnetic snap-back on release.
 * - A radial sheen (CSS `::after`, variables `--mag-glow-*`) follows the
 *   cursor inside the control while it is hovered.
 * - The pull is proportional to the control's size so small buttons do not
 *   wander away from the cursor.
 */

const MAGNETIC_SELECTOR = [
  '.saas-btn',
  '.btn',
  '.ex-btn',
  '.o-btn',
  '.nw-btn',
  '.analyze-btn',
  '.nav-cta',
  '.nav-signin',
  '.nav-link',
  '.home-toggle',
  '.btn-primary-crimson',
  '.btn-secondary-glass',
].join(',');

const MAX_PULL_X = 7; // px at the horizontal edge of the control
const MAX_PULL_Y = 6; // px at the vertical edge of the control
const STIFFNESS = 0.16; // spring pull toward the cursor
const DAMPING = 0.72; // spring damping (slightly under-damped for snap-back)
const SETTLE = 0.04; // px / px-per-frame threshold to rest the loop

interface MagneticState {
  el: HTMLElement;
  x: number;
  y: number;
  vx: number;
  vy: number;
  tx: number;
  ty: number;
}

function clampUnit(value: number): number {
  return Math.max(-1, Math.min(1, value));
}

function isDisabled(el: HTMLElement): boolean {
  return (
    el.hasAttribute('disabled') ||
    el.getAttribute('aria-disabled') === 'true' ||
    el.classList.contains('disabled')
  );
}

export function mountMagneticButtons(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const root = document.documentElement;
  if (root.dataset.magneticBound) return;
  root.dataset.magneticBound = '1';

  const finePointer = window.matchMedia('(hover: hover) and (pointer: fine)');
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const enabled = () => finePointer.matches && !reducedMotion.matches;

  let state: MagneticState | null = null;
  let raf = 0;

  const clearEl = (el: HTMLElement) => {
    el.style.removeProperty('translate');
    el.style.removeProperty('--mag-glow-x');
    el.style.removeProperty('--mag-glow-y');
    el.style.removeProperty('--mag-glow-opacity');
    el.classList.remove('is-magnetic', 'is-magnetic-press');
  };

  const stop = () => {
    if (state) clearEl(state.el);
    state = null;
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  };

  const tick = () => {
    raf = 0;
    if (!state) return;
    const s = state;
    if (!s.el.isConnected) {
      state = null;
      return;
    }

    s.vx = (s.vx + (s.tx - s.x) * STIFFNESS) * DAMPING;
    s.vy = (s.vy + (s.ty - s.y) * STIFFNESS) * DAMPING;
    s.x += s.vx;
    s.y += s.vy;

    const atRest =
      Math.abs(s.tx - s.x) < SETTLE &&
      Math.abs(s.ty - s.y) < SETTLE &&
      Math.abs(s.vx) < SETTLE &&
      Math.abs(s.vy) < SETTLE;

    if (atRest) {
      s.x = s.tx;
      s.y = s.ty;
      s.vx = 0;
      s.vy = 0;
      s.el.style.translate = `${s.x.toFixed(2)}px ${s.y.toFixed(2)}px`;
      if (s.tx === 0 && s.ty === 0) {
        stop();
      }
      return;
    }

    s.el.style.translate = `${s.x.toFixed(2)}px ${s.y.toFixed(2)}px`;
    raf = requestAnimationFrame(tick);
  };

  const ensureLoop = () => {
    if (!raf) raf = requestAnimationFrame(tick);
  };

  const release = () => {
    if (!state) return;
    state.tx = 0;
    state.ty = 0;
    state.el.style.setProperty('--mag-glow-opacity', '0');
    state.el.classList.remove('is-magnetic-press');
    ensureLoop();
  };

  const findTarget = (eventTarget: EventTarget | null): HTMLElement | null => {
    if (!(eventTarget instanceof Element)) return null;
    const el = eventTarget.closest<HTMLElement>(MAGNETIC_SELECTOR);
    if (!el || isDisabled(el)) return null;
    return el;
  };

  const onPointerMove = (e: PointerEvent) => {
    if (!enabled() || e.pointerType === 'touch') return;

    const el = findTarget(e.target);
    if (!el) {
      release();
      return;
    }

    if (state && state.el !== el) {
      clearEl(state.el);
      state = null;
    }

    // Measure the un-translated box so the pull does not feed back on itself.
    const rect = el.getBoundingClientRect();
    const offX = state && state.el === el ? state.x : 0;
    const offY = state && state.el === el ? state.y : 0;
    const baseLeft = rect.left - offX;
    const baseTop = rect.top - offY;

    const px = rect.width > 0 ? (e.clientX - baseLeft) / rect.width : 0.5;
    const py = rect.height > 0 ? (e.clientY - baseTop) / rect.height : 0.5;
    const relX = clampUnit((px - 0.5) * 2);
    const relY = clampUnit((py - 0.5) * 2);

    const pullX = Math.min(MAX_PULL_X, rect.width * 0.12);
    const pullY = Math.min(MAX_PULL_Y, rect.height * 0.16);

    if (!state) {
      state = { el, x: 0, y: 0, vx: 0, vy: 0, tx: 0, ty: 0 };
      el.classList.add('is-magnetic');
    }
    state.tx = relX * pullX;
    state.ty = relY * pullY;

    el.style.setProperty('--mag-glow-x', `${clampUnit(px) * 100}%`);
    el.style.setProperty('--mag-glow-y', `${clampUnit(py) * 100}%`);
    el.style.setProperty('--mag-glow-opacity', '1');
    ensureLoop();
  };

  const onPointerDown = (e: PointerEvent) => {
    if (!enabled() || e.pointerType === 'touch') return;
    onPointerMove(e);
    if (state && state.el === findTarget(e.target)) {
      state.el.classList.add('is-magnetic-press');
    }
  };

  const onPointerUp = () => {
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('.is-magnetic-press'))) {
      el.classList.remove('is-magnetic-press');
    }
  };

  const onEnvChange = () => {
    if (!enabled()) stop();
  };

  document.addEventListener('pointermove', onPointerMove, { passive: true });
  document.addEventListener('pointerdown', onPointerDown, { passive: true });
  document.addEventListener('pointerup', onPointerUp, { passive: true });
  document.addEventListener('pointercancel', () => {
    onPointerUp();
    release();
  }, { passive: true });
  root.addEventListener('mouseleave', release);
  window.addEventListener('blur', stop);
  window.addEventListener('scroll', release, { passive: true, capture: true });
  finePointer.addEventListener?.('change', onEnvChange);
  reducedMotion.addEventListener?.('change', onEnvChange);
}
