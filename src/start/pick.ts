// The first page: which printer? It opens when the address names none, and
// only then: a link with ?printer= (or ?engine=) goes straight to the
// simulator. The simulator's program loads after the choice (src/start.ts).
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import { DEVICES } from '../emu/device';
import { FLSUN_DELTAS, PROFILES, SOVOL_M1D } from '../sim/profiles';

// each printer's picture, its 3D model's (560 x 560)
const PICTURES = import.meta.glob<string>('./*.webp', { eager: true, query: '?url', import: 'default' });

/** Does the address leave the printer open? */
export function needsPick(search: string): boolean {
  const q = new URLSearchParams(search);
  return !q.has('printer') && !q.has('engine');
}

/** The address of a printer, on Kiln OS's Klipper or simulated; what else it asks for stays */
export function printerLink(search: string, id: string, klipper: boolean): string {
  const q = new URLSearchParams(search);
  q.set('printer', id);
  if (!klipper) q.set('engine', 'sim');
  return `?${q}`;
}

/** The page: `klipper` false where the browser can't run Kiln OS's Klipper */
export function showPick(klipper: boolean, search = location.search): void {
  document.body.classList.add('picking');
  const main = document.createElement('main');
  main.className = 'pick';
  const h = document.createElement('h2');
  h.textContent = 'Pick your printer';
  const list = document.createElement('ul');
  const light = document.createElement('p');
  light.append('Lighter and quicker to open, without Klipper: ');
  let lights = 0;
  // (the M1D and the FLSuns have no simulated engine)
  const m1d = klipper ? [SOVOL_M1D] : [];
  const deltas = klipper ? FLSUN_DELTAS : [];
  for (const p of [...PROFILES, ...deltas, ...m1d]) {
    const real = klipper && p.id in DEVICES;
    const a = document.createElement('a');
    a.href = printerLink(search, p.id, real);
    const name = document.createElement('b');
    name.textContent = p.name;
    const what = document.createElement('small');
    what.textContent = p === SOVOL_M1D ? "Runs Sovol's own Klipper" : real && p.id === 'u1' ? "Runs Snapmaker's own Klipper" : deltas.includes(p) ? "Runs Kiln OS's Klipper" : real ? "Runs Kiln OS's Klipper and its touchscreen" : 'Simulated, without Klipper';
    const src = PICTURES[`./${p.id}.webp`];
    if (src) {
      const img = document.createElement('img');
      img.src = src;
      img.alt = '';
      img.width = img.height = 560;
      a.append(img);
    }
    a.append(name, what);
    const li = document.createElement('li');
    li.append(a);
    list.append(li);
    if (real && PROFILES.includes(p)) {
      const s = document.createElement('a');
      s.href = printerLink(search, p.id, false);
      s.textContent = p.name;
      if (lights++) light.append(', ');
      light.append(s);
    }
  }
  if (!klipper) light.textContent = "This browser can't run Kiln OS's Klipper. A recent Chrome or Edge can.";
  main.append(h, list, light);
  document.getElementById('stage')?.before(main);
}
