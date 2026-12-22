type SearchItem = {
  label: string;
  href: string;
  note: string;
  keys: string;
};

const ITEMS: SearchItem[] = [
  { label: 'Main home page', href: '/', note: 'Vaelor public site', keys: 'home main landing vaelor pages' },
  { label: 'Member dashboard', href: '/member/dashboard', note: 'Account overview', keys: 'member dashboard green overview account' },
  { label: 'Signals desk', href: '/member', note: 'Live signals & tickets', keys: 'signals tickets live entry stop target' },
  { label: 'Execution terminal', href: '/execution', note: 'MT5 bridge & positions', keys: 'execution terminal mt5 bridge orders positions' },
  { label: 'Macro dashboard', href: '/dashboard', note: 'COT & market structure', keys: 'macro cot structure positioning dashboard' },
  { label: 'Live terminal', href: '/terminal', note: 'Charts & price action', keys: 'terminal chart xauusd gold price' },
  { label: 'Trading floor', href: '/floor', note: 'Explorable market map', keys: 'floor map explore stations' },
  { label: 'AI desk', href: '/ai', note: 'MCP & machine access', keys: 'ai mcp machine analysis' },
  { label: 'News wire', href: '/news', note: 'Calendar & macro events', keys: 'news calendar events wire' },
  { label: 'Documentation', href: '/docs', note: 'Manual & guides', keys: 'docs documentation manual help guide' },
  { label: 'Market structure guide', href: '/docs/05-market-structure', note: 'Positioning playbook', keys: 'market structure cot guide' },
];

function norm(value: string): string {
  return value.toLowerCase().trim();
}

export function mountMemberSearch(): void {
  if (typeof document === 'undefined') return;
  const root = document.querySelector<HTMLElement>('[data-md-search]');
  const input = document.getElementById('mdSearchInput') as HTMLInputElement | null;
  const list = document.getElementById('mdSearchResults') as HTMLElement | null;
  if (!root || !input || !list || root.dataset.bound === '1') return;
  root.dataset.bound = '1';

  let active = -1;
  let current: SearchItem[] = [];

  function close(): void {
    list.hidden = true;
    list.innerHTML = '';
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    active = -1;
    current = [];
  }

  function render(items: SearchItem[], query: string): void {
    current = items.slice(0, 7);
    list.innerHTML = '';
    active = current.length ? 0 : -1;
    if (!current.length) {
      const empty = document.createElement('div');
      empty.className = 'md-search-empty';
      empty.textContent = query ? `No results for "${query}"` : 'Type to search pages and tools.';
      list.appendChild(empty);
      list.hidden = false;
      input.setAttribute('aria-expanded', 'true');
      return;
    }
    current.forEach((item, index) => {
      const row = document.createElement('a');
      row.className = 'md-search-item';
      row.href = item.href;
      row.id = `md-search-opt-${index}`;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', index === active ? 'true' : 'false');
      if (index === active) row.classList.add('is-active');

      const text = document.createElement('span');
      text.className = 'md-search-text';
      const label = document.createElement('span');
      label.className = 'md-search-label';
      label.textContent = item.label;
      const note = document.createElement('span');
      note.className = 'md-search-note';
      note.textContent = item.note;
      text.append(label, note);

      const arrow = document.createElement('i');
      arrow.className = 'fa-solid fa-arrow-right md-search-arrow';
      arrow.setAttribute('aria-hidden', 'true');

      row.append(text, arrow);
      row.addEventListener('mouseenter', () => {
        active = index;
        syncActive();
      });
      row.addEventListener('mousedown', (event) => {
        // Prevent input blur before navigation.
        event.preventDefault();
      });
      list.appendChild(row);
    });
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    syncActive();
  }

  function syncActive(): void {
    const options = Array.from(list.querySelectorAll<HTMLElement>('.md-search-item'));
    options.forEach((option, index) => {
      const on = index === active;
      option.classList.toggle('is-active', on);
      option.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    if (active >= 0 && options[active]) {
      input.setAttribute('aria-activedescendant', options[active].id);
      options[active].scrollIntoView({ block: 'nearest' });
    } else {
      input.removeAttribute('aria-activedescendant');
    }
  }

  function search(query: string): SearchItem[] {
    const q = norm(query);
    if (!q) return ITEMS.slice(0, 6);
    const scored = ITEMS.map((item) => {
      const hay = norm(`${item.label} ${item.note} ${item.keys}`);
      let score = 0;
      if (norm(item.label) === q) score += 100;
      if (norm(item.label).startsWith(q)) score += 40;
      if (hay.includes(q)) score += 20;
      q.split(/\s+/).filter(Boolean).forEach((part) => { if (hay.includes(part)) score += 6; });
      return { item, score };
    }).filter((entry) => entry.score > 0);
    scored.sort((a, b) => b.score - a.score || a.item.label.localeCompare(b.item.label));
    return scored.map((entry) => entry.item);
  }

  function open(): void {
    render(search(input.value), input.value.trim());
  }

  input.addEventListener('focus', open);
  input.addEventListener('input', open);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (list.hidden) open();
      if (!current.length) return;
      active = Math.min(current.length - 1, active + 1);
      syncActive();
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (list.hidden) open();
      if (!current.length) return;
      active = Math.max(0, active - 1);
      syncActive();
      return;
    }
    if (event.key === 'Enter') {
      if (!list.hidden && active >= 0 && current[active]) {
        event.preventDefault();
        window.location.assign(current[active].href);
      }
      return;
    }
    if (event.key === 'Escape') {
      close();
      input.blur();
    }
  });

  root.addEventListener('focusout', () => {
    window.setTimeout(() => {
      if (!root.contains(document.activeElement)) close();
    }, 0);
  });

  document.addEventListener('pointerdown', (event) => {
    if (!root.contains(event.target as Node)) close();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    const tag = target?.tagName?.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) return;
    event.preventDefault();
    input.focus();
    open();
  });
}
