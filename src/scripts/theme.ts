/**
 * Site-wide theme controller (dark-first).
 *
 * Contract:
 * - <html data-theme="dark|light"> is the source of truth for CSS.
 * - localStorage key 'vaelor-theme' persists an explicit user choice.
 * - window event 'vaelor:themechange' is dispatched with { detail: { theme } }.
 * - Default is always 'dark' (never the OS preference).
 *
 * Browser-safe and idempotent: initTheme()/mountThemeToggle() may be called
 * from a <head> module before <body> exists.
 */

export type Theme = 'dark' | 'light';

export const THEME_STORAGE_KEY = 'vaelor-theme';

function isTheme(value: unknown): value is Theme {
  return value === 'dark' || value === 'light';
}

function toggleLabel(theme: Theme): string {
  return theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
}

function readStoredTheme(): Theme | null {
  try {
    if (typeof window === 'undefined') return null;
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isTheme(stored) ? stored : null;
  } catch {
    return null;
  }
}

function syncToggleLabels(theme: Theme): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (root) root.dataset.currentTheme = theme;

  const label = toggleLabel(theme);
  const toggles = document.querySelectorAll<HTMLElement>('[data-theme-toggle]');
  for (const el of Array.from(toggles)) {
    el.setAttribute('aria-label', label);
    el.setAttribute('title', label);
    el.dataset.currentTheme = theme;
  }
}

/**
 * Read the active theme: persisted choice first, then the document attribute,
 * then the brand default ('dark').
 */
export function getTheme(): Theme {
  const stored = readStoredTheme();
  if (stored) return stored;

  if (typeof document !== 'undefined') {
    const attr = document.documentElement?.dataset?.theme;
    if (isTheme(attr)) return attr;
  }
  return 'dark';
}

/**
 * Apply a theme to the document and notify listeners. Safe to call from <head>
 * before <body> exists.
 */
export function applyTheme(theme: Theme): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (!root) return;

  root.dataset.theme = theme;
  root.style.colorScheme = theme;

  let meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.setAttribute('name', 'color-scheme');
    (document.head || root).appendChild(meta);
  }
  meta.setAttribute('content', theme);

  syncToggleLabels(theme);

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<{ theme: Theme }>('vaelor:themechange', { detail: { theme } }));
  }
}

/** Resolve and apply the initial theme; returns the applied value. */
export function initTheme(): Theme {
  const theme = getTheme();
  applyTheme(theme);
  return theme;
}

/** Flip the theme, persist the choice, apply it, and return the new value. */
export function toggleTheme(): Theme {
  const next: Theme = getTheme() === 'dark' ? 'light' : 'dark';
  try {
    if (typeof window !== 'undefined') window.localStorage.setItem(THEME_STORAGE_KEY, next);
  } catch {
    // Storage can be unavailable (private mode / blocked cookies): the theme
    // still applies for this page view.
  }
  applyTheme(next);
  return next;
}

/**
 * Bind delegated click handling for [data-theme-toggle] controls and sync
 * across tabs. Idempotent; safe before <body> exists.
 */
export function mountThemeToggle(): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const root = document.documentElement;
  if (!root || root.dataset.themeToggleBound === '1') return;
  root.dataset.themeToggleBound = '1';

  document.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const toggle = target.closest('[data-theme-toggle]');
    if (!toggle) return;
    event.preventDefault();
    toggleTheme();
  });

  window.addEventListener('storage', (event) => {
    if (event.key !== THEME_STORAGE_KEY) return;
    if (isTheme(event.newValue)) {
      applyTheme(event.newValue);
      return;
    }
    // Key removed or invalid: fall back to the document attribute / default.
    applyTheme(getTheme());
  });

  const resync = () => syncToggleLabels(getTheme());
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', resync, { once: true });
  } else {
    resync();
  }
}
