// The printer's host: klippy's load (its work charged to the printer's
// clock at the host's speed: kiln_lockstep.py) and, with server/, the
// containers' (server/limits.py, at /kiln-limits/ on the page's server:
// Moonraker's and HelixScreen's CPU and memory limited to the host's).
// The Host load card shows them.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { Card } from './cards';

export interface HostLimits {
  host: string;                       // 'off' or a key of hosts
  hosts: Record<string, string>;      // key -> the host's description
}

interface Stat {
  role: 'moonraker' | 'helix';
  cpu_pct: number;                    // % of one of the server's cores
  cpu_of_limit: number | null;        // % of its limit
  memory_mb: number;
  memory_limit_mb: number;
}

const BASE = '/kiln-limits/';

/** The limits service's state, or null when it isn't running */
export async function getLimits(): Promise<HostLimits | null> {
  try {
    const r = await fetch(BASE + 'limits', { cache: 'no-store' });
    return r.ok ? ((await r.json()) as HostLimits) : null;
  } catch {
    return null;
  }
}

/** The containers under another host's limits (live: nothing restarts) */
export async function setHost(host: string): Promise<void> {
  const r = await fetch(BASE + 'limits', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ host }),
  });
  if (!r.ok) throw new Error(`limits: ${r.status} ${await r.text()}`);
}

export interface HostLoadSources {
  /** klippy's work per printer second: here, and as charged to the host (-1: none); null before it reports */
  klippy: () => { here: number; host: number } | null;
  containers: () => boolean;          // server/'s limits service is there
  helixContainer: () => string;       // the container of the bezel's HelixScreen
  hostName: () => string;
  charged: () => boolean;             // a host chosen (not Off)
  /** the printer's own host, on or off (the header's pill); null: none measured */
  host: { name: string; on: () => boolean; set: (on: boolean) => void } | null;
}

// a level's color: green under 60%, yellow to 90%, red from there
const level = (pct: number) => (pct >= 90 ? 'hot' : pct >= 60 ? 'warm' : 'ok');

const bar = (pct: number, title: string) => {
  const hot = pct >= 90 ? ' hot' : pct >= 60 ? ' warm' : '';
  return `<span class="hl-bar${hot}" title="${title}"><i style="width:${Math.min(100, pct).toFixed(0)}%"></i></span>`;
};

/**
 * The Host load card: klippy, Moonraker and the HelixScreen the bezel
 * shows: CPU against the host's (or, Off, one of this machine's cores),
 * memory against the limit, every 2 s while the card is open
 */
export function hostLoadCard(card: Card, src: HostLoadSources): void {
  const table = document.createElement('div');
  table.className = 'host-load';
  card.body.appendChild(table);
  // the header: CPU and memory at a glance (the worst of klippy, Moonraker
  // and HelixScreen), and the printer's host on or off
  const dots = document.createElement('span');
  dots.className = 'hl-dots';
  dots.innerHTML = '<span class="hl-dot" data-k="cpu"><i></i>CPU</span><span class="hl-dot" data-k="mem"><i></i>Mem</span>';
  card.tools.appendChild(dots);
  const dot = (k: string, pct: number | null, what: string) => {
    const d = dots.querySelector(`[data-k="${k}"]`) as HTMLElement;
    d.className = `hl-dot ${pct === null ? 'none' : level(pct)}`;
    d.title = pct === null ? `${what}: nothing measured yet` : `${what}: ${pct.toFixed(0)}% at the most`;
  };
  if (src.host) {
    const h = src.host;
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'hl-pill';
    const mark = () => {
      const on = h.on();
      pill.classList.toggle('on', on);
      pill.setAttribute('aria-pressed', String(on));
      pill.textContent = `${h.name}: ${on ? 'On' : 'Off'}`;
      pill.title = on
        ? `klippy's work takes printer time as on the ${h.name} (measured on it); with server/, Moonraker and HelixScreen get its CPU and memory. Click: this machine's speed, no limits`
        : `This machine's speed, no limits. Click: as on the ${h.name} (klippy charged at its speed; with server/, the containers limited to it)`;
    };
    pill.addEventListener('click', () => { h.set(!h.on()); mark(); void tick(); });
    mark();
    card.tools.appendChild(pill);
  }
  const container = (label: string, s: Stat | undefined) => {
    if (!s) return `<div class="hl-row"><span class="hl-name">${label}</span><span class="hl-none">not running</span></div>`;
    const of = s.cpu_of_limit ?? s.cpu_pct;
    const memOf = s.memory_limit_mb ? (s.memory_mb / s.memory_limit_mb) * 100 : 0;
    return `<div class="hl-row">
      <span class="hl-name">${label}</span>
      ${bar(of, `CPU: ${s.cpu_pct.toFixed(1)}% of one of this server's cores`)}<b>${of.toFixed(0)}% CPU</b>
      ${bar(memOf, 'Memory: of its limit')}<b>${s.memory_mb.toFixed(0)} MB</b><small>of ${s.memory_limit_mb >= 16384 ? 'the server' : `${s.memory_limit_mb} MB`}</small>
    </div>`;
  };
  const klippyRow = () => {
    const k = src.klippy();
    if (!k) return '<div class="hl-row"><span class="hl-name">klippy</span><span class="hl-none">no load yet (it reports as the printer runs)</span></div>';
    const charged = k.host >= 0;
    const pct = (charged ? k.host : k.here) * 100;
    const late = charged && k.host >= 1;
    return `<div class="hl-row">
      <span class="hl-name">klippy</span>
      ${bar(pct, charged ? "Its work at the host's speed, per printer second: 100% is all of one of the host's cores" : "Its work in this tab, per printer second")}<b>${pct.toFixed(0)}% CPU</b>
      <span class="hl-wide">${charged ? `${(k.here * 100).toFixed(1)}% here${late ? ': <em>more than the host has</em>' : ''}` : 'in this tab'}</span>
    </div>`;
  };
  let busy = false;
  const tick = async () => {
    // folded too: the header's dots
    if (busy || card.root.hidden) return;
    busy = true;
    let rows = klippyRow();
    const k = src.klippy();
    let cpu: number | null = k ? (k.host >= 0 ? k.host : k.here) * 100 : null;
    let mem: number | null = null;
    try {
      if (src.containers()) {
        const helix = src.helixContainer();
        const r = await fetch(`${BASE}stats?names=kiln-sim-moonraker,${helix}`, { cache: 'no-store' });
        if (!r.ok) throw new Error(String(r.status));
        const c = ((await r.json()) as { containers: Record<string, Stat> }).containers;
        rows += container('Moonraker', c['kiln-sim-moonraker']) + container('HelixScreen', c[helix]);
        for (const st of [c['kiln-sim-moonraker'], c[helix]]) {
          if (!st) continue;
          cpu = Math.max(cpu ?? 0, st.cpu_of_limit ?? st.cpu_pct);
          if (st.memory_limit_mb) mem = Math.max(mem ?? 0, (st.memory_mb / st.memory_limit_mb) * 100);
        }
      }
    } catch (e) {
      rows += `<p class="hl-note">No container load from server/ (${e}).</p>`;
    } finally {
      busy = false;
    }
    table.innerHTML = rows + `<p class="hl-note">${src.charged()
      ? `As on the ${src.hostName()}: CPU is % of one of that host's cores (klippy: its work at that host's speed, which takes printer time).`
      : 'Printer host Off: this machine\'s speed, no limits. CPU is % of one of its cores.'}</p>`;
    dot('cpu', cpu, 'CPU');
    dot('mem', mem, 'Memory');
  };
  void tick();
  setInterval(() => void tick(), 2000);
}
