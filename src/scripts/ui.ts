/**
 * Shared UI layer: scroll motion, close buttons, progress bar, theme toggle.
 * English-only site. Idempotent — safe to import from every layout.
 */
import { mountCollapsibles } from './collapsible.ts';
import { mountMagneticButtons } from './magnetic.ts';
import { mountThemeToggle } from './theme.ts';

function mountScrollProgress(): void {
  const bar = document.getElementById('scrollProgress');
  if (!bar || bar.dataset.bound) return;
  bar.dataset.bound = '1';
  const update = () => {
    const max = document.documentElement.scrollHeight - window.innerHeight;
    const pct = max > 0 ? Math.min(100, (window.scrollY / max) * 100) : 0;
    bar.style.width = `${pct}%`;
  };
  window.addEventListener('scroll', update, { passive: true });
  window.addEventListener('resize', update, { passive: true });
  update();
}

function mountReveals(): void {
  const nodes = Array.from(document.querySelectorAll<HTMLElement>('.reveal'));
  if (!nodes.length) return;
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || !('IntersectionObserver' in window)) {
    nodes.forEach((el) => el.classList.add('in'));
    return;
  }
  const io = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        entry.target.classList.add('in');
        io.unobserve(entry.target);
      }
    }
  }, { threshold: 0.12, rootMargin: '0px 0px -40px 0px' });
  nodes.forEach((el) => io.observe(el));
}

function mountClosers(): void {
  document.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-close]');
    if (!btn) return;
    const selector = btn.dataset.close || '.overlay, [data-modal], #signin-modal, #vaelorFeatureLock';
    const target = btn.closest<HTMLElement>(selector) || document.querySelector<HTMLElement>(selector);
    if (!target) return;
    target.classList.add('hidden');
    target.setAttribute('aria-hidden', 'true');
    if (target.id === 'vaelorFeatureLock') target.remove();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('.overlay:not(.hidden), [data-modal]:not(.hidden), #signin-modal:not(.hidden), #vaelorFeatureLock'))) {
      el.classList.add('hidden');
      if (el.id === 'vaelorFeatureLock') el.remove();
    }
  });
}

export function mountUI(): void {
  if (typeof document === 'undefined') return;
  mountScrollProgress();
  mountReveals();
  mountClosers();
  mountCollapsibles();
  mountMagneticButtons();
  mountThemeToggle();
}
