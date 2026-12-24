// The page's right column as cards: a
// header with a chevron, an icon and a name that folds the card, its status
// when folded, its own tools on the right. The Cards menu in the top bar
// shows or hides each one. The grip at a header's left drags its card up or
// down (or Up/Down keys on it). Folded, hidden and the order are remembered.
// The order is CSS order, never a DOM move: an iframe that moves reloads.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { Transport } from './sim/moonraker';
import type { ConsoleLine } from './sim/printer';

const KEY = 'kiln-sim.cards';

interface CardState { off: string[]; folded: string[]; order: string[] }

function load(): CardState {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return { off: s.off ?? [], folded: s.folded ?? [], order: s.order ?? [] };
  } catch {
    return { off: [], folded: [], order: [] };
  }
}

export interface Card {
  root: HTMLElement;
  body: HTMLElement;
  tools: HTMLElement;   // the header's right side
  setStatus(s: string): void;  // shown after the name while folded
}

export class Cards {
  private state = load();
  private menuList: HTMLElement;
  private ids: string[] = [];   // the cards in the page's order

  constructor(private host: HTMLElement, menuHost: HTMLElement) {
    const menu = document.createElement('details');
    menu.className = 'cards-menu';
    menu.innerHTML = '<summary title="Which cards the page shows">Cards ▾</summary><div></div>';
    this.menuList = menu.querySelector('div') as HTMLElement;
    menuHost.appendChild(menu);
    document.addEventListener('click', (e) => {
      if (menu.open && !menu.contains(e.target as Node)) menu.open = false;
    });
  }

  private save(): void {
    localStorage.setItem(KEY, JSON.stringify(this.state));
  }

  // the saved order first, then cards it doesn't know yet, as added
  private place(): void {
    const saved = this.state.order.filter((x) => this.ids.includes(x));
    this.ids = saved.concat(this.ids.filter((x) => !saved.includes(x)));
    this.ids.forEach((x, i) => {
      const el = this.host.querySelector<HTMLElement>(`:scope > .card[data-card="${x}"]`);
      if (el) el.style.order = String(i);
    });
  }

  private move(id: string, to: number): void {
    const from = this.ids.indexOf(id);
    to = Math.max(0, Math.min(this.ids.length - 1, to));
    if (from < 0 || from === to) return;
    this.ids.splice(from, 1);
    this.ids.splice(to, 0, id);
    this.state.order = this.ids.slice();
    this.save();
    this.place();
    window.dispatchEvent(new Event('resize'));
  }

  // drag by the grip: the card takes the place of the one under the pointer
  private grip(grip: HTMLElement, root: HTMLElement, id: string): void {
    grip.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      root.classList.add('dragging');
      this.host.classList.add('dragging-cards');
      const over = (ev: PointerEvent) => {
        const shown = this.ids.map((x) => this.host.querySelector<HTMLElement>(`:scope > .card[data-card="${x}"]`))
          .filter((el): el is HTMLElement => !!el && !el.hidden);
        let to = shown.indexOf(root);
        for (const [i, el] of shown.entries()) {
          if (el === root) continue;
          const r = el.getBoundingClientRect();
          if (i < to && ev.clientY < r.top + r.height / 2) { to = i; break; }
          if (i > to && ev.clientY > r.top + r.height / 2) to = i;
        }
        const target = shown[to];
        if (target && target !== root) this.move(id, this.ids.indexOf(target.dataset.card as string));
        // keep the column scrolling while dragging near its ends
        const h = this.host.getBoundingClientRect();
        if (ev.clientY < h.top + 30) this.host.scrollTop -= 12;
        else if (ev.clientY > h.bottom - 30) this.host.scrollTop += 12;
      };
      const up = () => {
        grip.removeEventListener('pointermove', over);
        grip.removeEventListener('pointerup', up);
        grip.removeEventListener('pointercancel', up);
        root.classList.remove('dragging');
        this.host.classList.remove('dragging-cards');
      };
      grip.addEventListener('pointermove', over);
      grip.addEventListener('pointerup', up);
      grip.addEventListener('pointercancel', up);
    });
    grip.addEventListener('click', (e) => e.stopPropagation());
    grip.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      e.preventDefault();
      e.stopPropagation();
      const shown = this.ids.filter((x) => !this.host.querySelector<HTMLElement>(`:scope > .card[data-card="${x}"]`)?.hidden);
      const next = shown[shown.indexOf(id) + (e.key === 'ArrowUp' ? -1 : 1)];
      if (next) this.move(id, this.ids.indexOf(next));
      grip.focus();
    });
  }

  add(id: string, title: string, icon: string): Card {
    const root = document.createElement('section');
    root.className = 'card';
    root.dataset.card = id;
    root.innerHTML = `<header class="card-head"><span class="card-grip" tabindex="0" role="button" aria-label="Move the ${title} card (drag, or Up and Down keys)" title="Drag to move this card"></span><span class="card-arr"></span>`
      + `<svg class="card-icon" viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>`
      + `<span class="card-name"></span><span class="card-stat"></span><span class="card-tools"></span></header>`
      + `<div class="card-body"></div>`;
    (root.querySelector('.card-name') as HTMLElement).textContent = title;
    const head = root.querySelector('.card-head') as HTMLElement;
    const tools = root.querySelector('.card-tools') as HTMLElement;
    const stat = root.querySelector('.card-stat') as HTMLElement;
    head.setAttribute('role', 'button');
    head.tabIndex = 0;
    const fold = (on: boolean) => {
      root.classList.toggle('folded', on);
      head.setAttribute('aria-expanded', String(!on));
      this.state.folded = this.state.folded.filter((x) => x !== id).concat(on ? [id] : []);
      this.save();
      window.dispatchEvent(new Event('resize'));
    };
    head.addEventListener('click', (e) => {
      if (tools.contains(e.target as Node)) return;
      fold(!root.classList.contains('folded'));
    });
    head.addEventListener('keydown', (e) => {
      if (e.target !== head || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      fold(!root.classList.contains('folded'));
    });
    root.classList.toggle('folded', this.state.folded.includes(id));
    head.setAttribute('aria-expanded', String(!root.classList.contains('folded')));
    root.hidden = this.state.off.includes(id);
    this.host.appendChild(root);
    this.ids.push(id);
    this.place();
    this.grip(root.querySelector('.card-grip') as HTMLElement, root, id);

    const item = document.createElement('label');
    item.innerHTML = '<input type="checkbox"> ';
    item.append(title);
    const box = item.querySelector('input') as HTMLInputElement;
    box.checked = !root.hidden;
    box.addEventListener('change', () => {
      root.hidden = !box.checked;
      this.state.off = this.state.off.filter((x) => x !== id).concat(box.checked ? [] : [id]);
      this.save();
      window.dispatchEvent(new Event('resize'));
    });
    this.menuList.appendChild(item);
    return {
      root, tools,
      body: root.querySelector('.card-body') as HTMLElement,
      setStatus: (s) => { stat.textContent = s; },
    };
  }
}

export const ICONS = {
  screen: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 20h8M12 17v3"/>',
  console: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m7 10 3 2-3 2M12 15h5"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1"/>',
  motor: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="2"/><path d="M12 4v4M12 16v4"/>',
  load: '<path d="M4 18a8 8 0 1 1 16 0"/><path d="m12 18 4-6"/>',
  peripherals: '<rect x="7" y="3" width="10" height="8" rx="1"/><path d="M9 11v3h6v-3M12 14v7M10 6h4"/>',
  tests: '<path d="M9 3h6M10 3v6L5 19a1.5 1.5 0 0 0 1.3 2h11.4a1.5 1.5 0 0 0 1.3-2L14 9V3"/><path d="M7.5 15h9"/>',
};

// klippy's terminal: what it answers (to the page, HelixScreen, a slicer)
// and what the page sends, with a line to send G-code
export function consoleCard(card: Card, transport: Transport): void {
  const list = document.createElement('ol');
  list.className = 'card-console';
  list.setAttribute('aria-live', 'polite');
  const form = document.createElement('form');
  form.className = 'card-console-input';
  form.innerHTML = '<input type="text" spellcheck="false" autocomplete="off" placeholder="G-code, e.g. G28 or PRINT_START" aria-label="G-code to send"><button type="submit">Send</button>';
  const input = form.querySelector('input') as HTMLInputElement;
  const history: string[] = [];
  let at = 0;
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const g = input.value.trim();
    if (!g) return;
    history.push(g);
    at = history.length;
    input.value = '';
    transport.call('printer.gcode.script', { script: g }).catch((err) => add({ time: 0, type: 'error', message: String(err) }));
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp' && at > 0) input.value = history[--at];
    else if (e.key === 'ArrowDown' && at < history.length) input.value = history[++at] ?? '';
    else return;
    e.preventDefault();
  });
  const add = (l: ConsoleLine) => {
    const li = document.createElement('li');
    li.className = l.type;
    li.textContent = l.message;
    const end = list.scrollTop + list.clientHeight >= list.scrollHeight - 4;
    list.appendChild(li);
    while (list.children.length > 500) list.firstChild?.remove();
    if (end) list.scrollTop = list.scrollHeight;
    card.setStatus(l.message);
  };
  transport.onConsole(add);
  card.body.append(list, form);
}
