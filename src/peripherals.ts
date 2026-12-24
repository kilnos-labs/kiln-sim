// The Peripherals card: the hardware plugged into the printer's host
// besides its boards. A card reader: a PN532 on a USB-serial adapter, or a
// LaneTag Bridge (a PN532 and a scale on USB; src/emu/pn532.js), with a tag
// to lay on it and a weight for the scale. A Flashforge VDS dryer
// (src/emu/vds.js). A USB camera: the chamber from the 3D view, served as
// Kiln serves a camera (server/camera.py). The AD5X's IFS (src/emu/
// ad5xifs.js): its cable, its power, its spools. And the delta's level switch
// (its Z probe) plugged in or not: unplugged, Kiln OS's config turns
// probing off as on a printer without one (_KILN_PROBE enabled: False).
//
// Hardware only: the Klipper add-ons that use it are not part of the
// simulator; they go on top (py/stage.sh: KILN_SIM_ADDONS).
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { Card } from './cards';
import { ntag215, openspoolNdef, uidFor } from './emu/pn532.js';

export interface PeripheralState {
  reader: boolean;          // a card reader is part of this printer
  bridge: boolean;          // ... and it is a LaneTag Bridge (USB, with a scale), not a PN532 on a USB-serial adapter
  weight: number;           // grams on the bridge's scale
  plugged: boolean;         // ... and plugged in
  tag: string | null;       // the tag on it (TAGS' id)
  camera: boolean;          // a USB camera plugged in
  probe: boolean;           // the level switch (Z probe) plugged in (PROBE_PRINTERS)
  vds: boolean;             // a Flashforge VDS dryer is part of this printer
  vdsPlugged: boolean;      // ... and plugged in
  vdsRoom: number;          // the room's humidity (%), where an idle chamber creeps back to
  vdsFast: boolean;         // the dryer's clock at 60x the printer's (an 8 h run in 8 min)
  vdsFaults: string[];      // each chamber's fault (src/emu/vds.js FAULTS, '' none)
  ifsPlugged: boolean;      // the AD5X's IFS: its cable in (IFS_PRINTERS)
  ifsPowered: boolean;      // ... on
  ifsSpools: number;        // ... a spool on channel n+1: bit n
}
export interface TagImage { uid: number[]; memory: Uint8Array }

export const READER_PATH = '/dev/ttyUSB0';
export const BRIDGE_PATH = '/dev/ttyACM0'; // a USB CDC device
/** The card reader's port */
export const readerPath = (s: PeripheralState): string => (s.bridge ? BRIDGE_PATH : READER_PATH);
/**
 * The camera's stream in `img` only while it is on screen: an open stream
 * keeps server/'s camera "watched", and the page renders the chamber
 * often only then (main.ts cameraFeed). Returns a refresh, for when `on`
 * changes; no picture yet (the first frames, or server/'s camera
 * restarting): tried again in 2 s.
 */
function whileShown(img: HTMLImageElement, on: () => boolean): () => void {
  let shown = false;
  const refresh = () => {
    const want = on() && shown;
    if (want && !img.getAttribute('src')) img.src = `/kiln-camera/webcam/stream?t=${Date.now()}`;
    else if (!want && img.getAttribute('src')) img.removeAttribute('src');
  };
  new IntersectionObserver((es) => { shown = es[es.length - 1].isIntersecting; refresh(); }).observe(img);
  img.addEventListener('error', () => { img.removeAttribute('src'); setTimeout(refresh, 2000); });
  return refresh;
}

// the printers with a USB camera here (Kiln's camera feature as its FLSun
// images run it)
const CAMERA_PRINTERS = ['flsunt1', 'flsunv400'];
export const hasCamera = (printer: string): boolean => CAMERA_PRINTERS.includes(printer);
// the Flashforge VDS dryer: the Creator 5 has its socket (/dev/ttyS3, the
// UART its stock screen drives it on); elsewhere a USB to RS-485 adapter
// (a CH340: /dev/ttyUSB*, after the card reader's PN532 adapter)
export function vdsPath(s: PeripheralState, printer: string): string {
  return printer === 'creator5pro' ? '/dev/ttyS3' : s.reader && !s.bridge ? '/dev/ttyUSB1' : '/dev/ttyUSB0';
}
const VDS_FAULTS: [string, string][] = [['', 'None'], ['humidity', 'Humidity sensor'], ['thermistor', 'Thermistor'],
  ['temperature', 'Temperature'], ['fan', 'Fan']];
// printers whose Kiln config has the probe guard (_KILN_PROBE)
export const PROBE_PRINTERS = ['flsunt1', 'flsunv400'];
// printers with an IFS on a port of their own (py/kiln_ad5x_config.py)
const IFS_PRINTERS = ['ad5x'];
const IFS_PATH = '/dev/ad5x-ifs';
const IFS_READY = 5; // src/emu/ad5xifs.js STATE_READY

// Spools' tags as their makers' writers leave them (OpenSpool), and a
// blank one to write
export const TAGS: { id: string; label: string; spool?: Record<string, string | number> }[] = [
  { id: 'pla-red', label: 'PLA red (OpenSpool)',
    spool: { type: 'PLA', color_hex: 'E53935', brand: 'Generic', min_temp: 190, max_temp: 220, bed_min_temp: 50, bed_max_temp: 60, weight: 1000 } },
  { id: 'petg-black', label: 'PETG black (OpenSpool)',
    spool: { type: 'PETG', color_hex: '1A1A1A', brand: 'Generic', min_temp: 230, max_temp: 250, bed_min_temp: 70, bed_max_temp: 80, weight: 1000 } },
  { id: 'pla-silk-gold', label: 'PLA Silk gold (OpenSpool)',
    spool: { type: 'PLA', subtype: 'Silk', color_hex: 'D4AF37', brand: 'Generic', min_temp: 200, max_temp: 230, bed_min_temp: 50, bed_max_temp: 60, weight: 1000 } },
  { id: 'blank', label: 'Blank NTAG215' },
];

const key = (printer: string) => `kiln-sim.peripherals.${printer}`;

export function loadPeripherals(printer: string): PeripheralState {
  let s: Record<string, unknown> = {};
  try {
    s = JSON.parse(localStorage.getItem(key(printer)) ?? '{}') ?? {};
  } catch { /* nothing saved, or not ours: the defaults */ }
  const faults = Array.isArray(s.vdsFaults) ? s.vdsFaults : [];
  return {
    reader: !!s.reader, bridge: !!s.bridge, weight: Math.max(0, Number(s.weight) || 0), plugged: s.plugged !== false,
    tag: typeof s.tag === 'string' ? s.tag : null, camera: !!s.camera, probe: s.probe !== false,
    vds: !!s.vds, vdsPlugged: s.vdsPlugged !== false, vdsRoom: Number(s.vdsRoom) || 45, vdsFast: !!s.vdsFast,
    vdsFaults: [0, 1].map((i) => (typeof faults[i] === 'string' ? faults[i] : '')),
    ifsPlugged: s.ifsPlugged !== false, ifsPowered: s.ifsPowered !== false,
    ifsSpools: typeof s.ifsSpools === 'number' ? s.ifsSpools & 15 : 0b0111, // new: channels 1 to 3
  };
}
function save(printer: string, s: PeripheralState): void {
  localStorage.setItem(key(printer), JSON.stringify(s));
}

/** kiln-sim-peripherals.cfg for these peripherals ('' : none): the hardware
 * Kiln OS's config itself has to know about */
export function peripheralsConfig(s: PeripheralState, printer: string, kilnConfig: boolean): string {
  if (s.probe || !kilnConfig || !PROBE_PRINTERS.includes(printer)) return '';
  return [
    '# The page\'s Peripherals card: the level switch unplugged. Probing off, as',
    '# Kiln OS has it on a printer without one (local.cfg): probe moves and new',
    '# meshes are refused, PRINT_START prints on the saved default mesh',
    '[gcode_macro _KILN_PROBE]',
    'variable_enabled: False',
    '',
  ].join('\n');
}

/** What the worker needs for the card reader (undefined: none) */
export function readerSetup(s: PeripheralState) {
  return s.reader ? { path: readerPath(s), plugged: s.plugged, tag: tagImage(s.tag), bridge: s.bridge, weight: s.weight }
    : undefined;
}

/** What the worker needs for the VDS (undefined: none) */
export function vdsSetup(s: PeripheralState, printer: string) {
  return s.vds
    ? { path: vdsPath(s, printer), plugged: s.vdsPlugged, roomRh: s.vdsRoom, rate: s.vdsFast ? 60 : 1, faults: s.vdsFaults.slice() }
    : undefined;
}

/** What the worker needs for the AD5X's IFS (undefined: not its printer) */
export function ifsSetup(s: PeripheralState, printer: string) {
  return IFS_PRINTERS.includes(printer)
    ? { path: IFS_PATH, plugged: s.ifsPlugged, powered: s.ifsPowered, spools: s.ifsSpools } : undefined;
}

/** The tag `id` as a new one holds it (null: none) */
export function tagImage(id: string | null): TagImage | null {
  const t = TAGS.find((x) => x.id === id);
  if (!t) return null;
  const uid = uidFor(t.id);
  return { uid, memory: ntag215(uid, t.spool ? openspoolNdef(t.spool as never) : []) };
}

export interface PeripheralsHooks {
  printer: string;                       // the printer's profile id
  kilnConfig: boolean;                   // it runs Kiln OS's config
  canRestart(): boolean;                 // asks first while a print runs
  plug(on: boolean): void;               // live, when the printer runs
  setTag(tag: TagImage | null): void;    // live
  setWeight(grams: number): void;        // live: the bridge's scale
  setCamera(on: boolean): void;          // live
  plugVds(on: boolean): void;            // live
  setVdsFault(chamber: number, fault: string): void; // live
  setVdsRoom(rh: number): void;          // live
  setVdsRate(rate: number): void;        // live
  plugIfs(on: boolean): void;            // live
  setIfsPower(on: boolean): void;        // live
  setIfsSpool(lane: number, on: boolean): void; // live
  server: Promise<boolean>;              // server/ runs (the camera needs its camera.py)
}

export interface VdsChamberView { state: number; paused: boolean; temp: number; shown: number; rh: number; target: number;
  humidityMode: boolean; total: number; fault: string; remaining: number }
export interface VdsView { version: string; boot: boolean; chambers: VdsChamberView[]; log: string[] }

export interface IfsLaneView { lane: number; loaded: boolean; tip: number; state: number; chan: number }

export interface PeripheralsView {
  /** The IFS's channels, and filament at the head's sensor (session.onIfs) */
  ifs(lanes: IfsLaneView[], head: boolean): void;
  /** The VDS's chambers as the dryer sees them (session.onVds) */
  vds(v: VdsView): void;
}

export function peripheralsCard(card: Card, state: PeripheralState, h: PeripheralsHooks): PeripheralsView {
  const api: PeripheralsView = { vds: () => {}, ifs: () => {} };
  const body = card.body;
  body.classList.add('periph');
  // the switch is a pin; what follows from it is Kiln OS's config's
  const probeRow = h.kilnConfig && PROBE_PRINTERS.includes(h.printer);
  const status = () => {
    const parts = [];
    if (state.reader) {
      if (state.bridge && state.weight) parts.push(`${state.weight} g`);
      parts.push(!state.plugged ? 'reader unplugged'
        : state.tag ? `tag: ${TAGS.find((t) => t.id === state.tag)?.label.split(' (')[0] ?? state.tag}` : 'reader, no tag');
    }
    if (state.camera && hasCamera(h.printer)) parts.push('camera');
    if (state.vds) parts.push(state.vdsPlugged ? 'VDS' : 'VDS unplugged');
    if (!state.probe && probeRow) parts.push('no level switch');
    if (IFS_PRINTERS.includes(h.printer)) {
      const n = [0, 1, 2, 3].filter((c) => state.ifsSpools & (1 << c)).length;
      parts.push(!state.ifsPlugged ? 'IFS unplugged' : !state.ifsPowered ? 'IFS off' : `IFS, ${n} spool${n === 1 ? '' : 's'}`);
    }
    card.setStatus(parts.join(', ') || 'none');
  };
  const row = (label: string, control: HTMLElement, note = '') => {
    const r = document.createElement('div');
    r.className = 'set-row';
    const l = document.createElement('span');
    l.className = 'set-label';
    l.textContent = label;
    r.append(l, control);
    if (note) {
      const n = document.createElement('small');
      n.textContent = note;
      r.appendChild(n);
    }
    body.appendChild(r);
    return r;
  };
  const seg = (options: [string, string][], value: () => string, pick: (v: string) => void, label: string) => {
    const s = document.createElement('span');
    s.className = 'card-seg';
    s.setAttribute('role', 'radiogroup');
    s.setAttribute('aria-label', label);
    const mark = () => s.querySelectorAll('button').forEach((b) => {
      const on = b.dataset.v === value();
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', String(on));
    });
    for (const [v, text] of options) {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.v = v;
      b.textContent = text;
      b.setAttribute('role', 'radio');
      b.addEventListener('click', () => { pick(v); mark(); });
      s.appendChild(b);
    }
    mark();
    return s;
  };

  // the level switch: part of the printer, so first
  if (probeRow) {
    row('Level switch', seg([['in', 'Plugged in'], ['out', 'Unplugged']],
      () => (state.probe ? 'in' : 'out'), (v) => {
        if ((v === 'in') === state.probe || !h.canRestart()) return;
        state.probe = v === 'in';
        save(h.printer, state);
        location.reload();
      }, 'Level switch'),
      'The Z probe. Unplugged, Kiln OS turns probing off (_KILN_PROBE enabled: False, as in local.cfg): '
      + 'probe moves and new meshes are refused, PRINT_START prints on the saved default mesh. Changing it restarts the printer');
  }

  if (IFS_PRINTERS.includes(h.printer)) ifsRows();

  const kind = () => (!state.reader ? 'off' : state.bridge ? 'bridge' : 'pn532');
  row('Card reader', seg([['off', 'None'], ['pn532', 'PN532 (USB)'], ['bridge', 'LaneTag Bridge']],
    kind, (v) => {
      if (v === kind() || !h.canRestart()) return;
      state.reader = v !== 'off';
      state.bridge = v === 'bridge';
      save(h.printer, state);
      location.reload();
    }, 'Card reader'),
    'An NFC reader for spool tags: a PN532 on a USB-serial adapter, or a LaneTag Bridge (a PN532 and a scale on USB). Changing it restarts the printer');

  if (hasCamera(h.printer)) cameraRow();
  vdsRows();
  if (!state.reader) { status(); return api; }

  row('Plugged in', seg([['in', 'In'], ['out', 'Out']], () => (state.plugged ? 'in' : 'out'), (v) => {
    state.plugged = v === 'in';
    save(h.printer, state);
    h.plug(state.plugged);
    status();
  }, 'Card reader plugged in'), state.bridge
    ? `Its USB port, ${readerPath(state)}: out, the port is gone as when the cable comes out`
    : `Its USB-serial port, ${READER_PATH}: out, the port is gone as when the cable comes out`);

  const pick = document.createElement('select');
  pick.className = 'periph-tag';
  pick.setAttribute('aria-label', 'Tag');
  for (const t of TAGS) pick.add(new Option(t.label, t.id));
  pick.value = state.tag ?? TAGS[0].id;
  const lay = document.createElement('button');
  lay.type = 'button';
  lay.className = 'set-button';
  const mark = () => {
    lay.textContent = state.tag ? 'Take it off' : 'Lay it on the reader';
    lay.classList.toggle('on', !!state.tag);
    pick.disabled = !!state.tag;
  };
  lay.addEventListener('click', () => {
    state.tag = state.tag ? null : pick.value;
    save(h.printer, state);
    h.setTag(tagImage(state.tag));
    mark();
    status();
  });
  const tagBox = document.createElement('span');
  tagBox.className = 'periph-tagbox';
  tagBox.append(pick, lay);
  row('Tag', tagBox, 'A spool\'s NFC tag (NTAG215). Laid on, the reader finds it');
  mark();
  if (state.bridge) scaleRow();
  status();
  return api;

  // The AD5X's IFS: its cable (its port, there or not), its power, its spools
  function ifsRows() {
    row('IFS cable', seg([['in', 'In'], ['out', 'Out']], () => (state.ifsPlugged ? 'in' : 'out'), (v) => {
      state.ifsPlugged = v === 'in';
      save(h.printer, state);
      h.plugIfs(state.ifsPlugged);
      status();
    }, 'IFS cable'), `The Flashforge IFS on its own firmware, run by Kiln OS's ifs.py over ${IFS_PATH} (the printer's ttyS4). `
      + 'Out: its port is gone, as with the cable pulled');
    const box = document.createElement('span');
    box.className = 'periph-ifs';
    let live: IfsLaneView[] | null = null;
    let head = false;
    const power = document.createElement('button');
    power.type = 'button';
    power.className = 'set-button';
    const lanes = [0, 1, 2, 3].map((c) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'periph-lane';
      b.textContent = String(c + 1);
      b.addEventListener('click', () => {
        const on = !(state.ifsSpools & (1 << c));
        state.ifsSpools ^= 1 << c;
        save(h.printer, state);
        h.setIfsSpool(c + 1, on);
        if (live?.[c]) live[c] = { ...live[c], loaded: on, tip: on ? live[c].tip : 0 };
        paint();
        status();
      });
      return b;
    });
    const headMark = document.createElement('small');
    headMark.className = 'periph-head';
    const paint = () => {
      power.textContent = `IFS: ${state.ifsPowered ? 'On' : 'Off'}`;
      power.classList.toggle('on', state.ifsPowered);
      power.setAttribute('aria-pressed', String(state.ifsPowered));
      lanes.forEach((b, c) => {
        const l = live?.[c];
        const loaded = !!(state.ifsSpools & (1 << c));
        b.classList.toggle('on', loaded);
        b.classList.toggle('moving', !!l && l.state !== IFS_READY && l.chan === c + 1);
        b.classList.toggle('off', !state.ifsPowered);
        b.setAttribute('aria-pressed', String(loaded));
        b.title = `Channel ${c + 1}: ` + (!loaded ? 'empty: click to put a spool in'
          : `spool in${l?.tip ? `, strand ${l.tip} mm out` : ''}: click to take it out`);
      });
      headMark.textContent = head ? 'filament at the head\'s sensor' : 'head\'s sensor empty';
      headMark.classList.toggle('on', head);
    };
    power.addEventListener('click', () => {
      state.ifsPowered = !state.ifsPowered;
      save(h.printer, state);
      h.setIfsPower(state.ifsPowered);
      paint();
      status();
    });
    box.append(power, ...lanes, headMark);
    row('Spools', box, 'Click a channel to put a spool in or take it out (the IFS sees it at once). A load feeds the strand to the head\'s filament sensor');
    api.ifs = (l, hd) => {
      live = l;
      head = hd;
      // an eject takes a spool out: the next start has it out too
      const spools = l.reduce((m, x, c) => (x.loaded ? m | (1 << c) : m), 0);
      if (spools !== state.ifsSpools) {
        state.ifsSpools = spools;
        save(h.printer, state);
        status();
      }
      paint();
    };
    paint();
  }

  // The camera, live
  function cameraRow() {
    const camRow = row('Camera', seg([['off', 'None'], ['usb', 'USB camera']],
      () => (state.camera ? 'usb' : 'off'), (v) => {
        state.camera = v === 'usb';
        save(h.printer, state);
        h.setCamera(state.camera);
        preview();
        status();
      }, 'Camera'), 'A UVC camera in the chamber: Kiln serves it at /webcam/ and adds it to Moonraker\'s webcams (HelixScreen, slicers)');
    const view = document.createElement('img');
    view.className = 'periph-cam';
    view.alt = 'The camera\'s stream, as Moonraker\'s clients get it';
    // the stream itself, through server/'s camera: what HelixScreen gets
    const previewSrc = whileShown(view, () => state.camera);
    const preview = () => {
      view.hidden = !state.camera;
      previewSrc();
    };
    camRow.appendChild(view);
    camRow.hidden = true;
    void h.server.then((on) => {
      camRow.hidden = false;
      if (!on) {
        (camRow.querySelector('.card-seg') as HTMLElement).hidden = true;
        (camRow.querySelector('small') as HTMLElement).textContent = 'Needs server/ (its camera.py serves the stream): it isn\'t running';
        return;
      }
      // the picture comes a moment after the frames start
      setTimeout(preview, 1500);
    });
  }

  // The bridge's scale: what is on its pan (an HX711 load cell, calibrated)
  function scaleRow() {
    const box = document.createElement('span');
    box.className = 'periph-tagbox';
    const range = document.createElement('input');
    range.type = 'range';
    range.min = '0';
    range.max = '1500';
    range.step = '5';
    range.value = String(state.weight);
    range.className = 'periph-weight';
    range.setAttribute('aria-label', 'Weight on the scale (g)');
    const shown = document.createElement('span');
    shown.className = 'periph-grams';
    const set = (g: number) => {
      state.weight = g;
      range.value = String(g);
      shown.textContent = g ? `${g} g` : 'empty';
      save(h.printer, state);
      h.setWeight(g);
      status();
    };
    range.addEventListener('input', () => set(Number(range.value)));
    const preset = (label: string, g: number) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'set-button';
      b.textContent = label;
      b.addEventListener('click', () => set(g));
      return b;
    };
    box.append(range, shown, preset('Empty', 0), preset('Full spool', 1245), preset('Half', 745));
    shown.textContent = state.weight ? `${state.weight} g` : 'empty';
    row('Scale', box, 'The weight on the bridge\'s scale (a 1 kg spool with its 245 g reel when full).');
  }

  // The Flashforge VDS dryer's rows: before the reader's (which stop without one)
  function vdsRows() {
    const socket = h.printer === 'creator5pro';
    row('VDS dryer', seg([['off', 'None'], ['vds', socket ? 'VDS (socket)' : 'VDS (USB RS-485)']],
      () => (state.vds ? 'vds' : 'off'), (v) => {
        if ((v === 'vds') === state.vds || !h.canRestart()) return;
        state.vds = v === 'vds';
        save(h.printer, state);
        location.reload();
      }, 'VDS dryer'),
      (socket ? 'A Flashforge VDS filament dryer in the printer\'s VDS socket (/dev/ttyS3)'
        : 'A Flashforge VDS filament dryer on a USB to RS-485 adapter')
      + '. Adding or removing it restarts the printer');
    if (!state.vds) return;
    row('VDS plugged in', seg([['in', 'In'], ['out', 'Out']], () => (state.vdsPlugged ? 'in' : 'out'), (v) => {
      state.vdsPlugged = v === 'in';
      save(h.printer, state);
      h.plugVds(state.vdsPlugged);
      status();
    }, 'VDS plugged in'), socket ? 'Its cable in the socket, /dev/ttyS3: out, the VDS stops answering'
      : `The adapter's USB port, ${vdsPath(state, h.printer)}: out, the port is gone as when the cable comes out`);
    const boxes = document.createElement('span');
    boxes.className = 'periph-vds';
    const info = document.createElement('small');
    const shown: HTMLElement[] = [];
    for (let i = 0; i < 2; i++) {
      const box = document.createElement('span');
      box.className = 'periph-vds-ch';
      const head = document.createElement('b');
      head.textContent = `Chamber ${'AB'[i]}`;
      const text = document.createElement('span');
      const fault = document.createElement('select');
      fault.setAttribute('aria-label', `Chamber ${'AB'[i]} fault`);
      for (const [v, l] of VDS_FAULTS) fault.add(new Option(v ? `Fault: ${l}` : 'No fault', v));
      fault.value = state.vdsFaults[i];
      fault.addEventListener('change', () => {
        state.vdsFaults[i] = fault.value;
        save(h.printer, state);
        h.setVdsFault(i, fault.value);
      });
      box.append(head, text, fault);
      shown.push(text);
      boxes.appendChild(box);
    }
    boxes.appendChild(info);
    row('Chambers', boxes, 'What the dryer\'s sensors read (the VDS shows the target while within 2 °C of it). A fault breaks that part: the thermistor and the fan end a run');
    const room = document.createElement('input');
    room.type = 'range'; room.min = '10'; room.max = '90'; room.step = '1';
    room.value = String(state.vdsRoom);
    room.className = 'periph-weight';
    room.setAttribute('aria-label', 'Room humidity (%)');
    const roomShown = document.createElement('span');
    roomShown.className = 'periph-grams';
    roomShown.textContent = `${state.vdsRoom} %`;
    room.addEventListener('input', () => {
      state.vdsRoom = Number(room.value);
      roomShown.textContent = `${state.vdsRoom} %`;
      save(h.printer, state);
      h.setVdsRoom(state.vdsRoom);
    });
    const roomBox = document.createElement('span');
    roomBox.className = 'periph-tagbox';
    roomBox.append(room, roomShown);
    row('Room humidity', roomBox, 'Idle chambers creep back to it; humidity mode starts a chamber above its limit (M21 A / B)');
    row('VDS clock', seg([['1', 'Real time'], ['60', '60x']], () => (state.vdsFast ? '60' : '1'), (v) => {
      state.vdsFast = v === '60';
      save(h.printer, state);
      h.setVdsRate(state.vdsFast ? 60 : 1);
    }, 'VDS clock'), 'At 60x an 8 h drying run takes 8 minutes of printer time');
    const state_ = (c: VdsChamberView) => c.fault === 'thermistor' || c.fault === 'fan' ? 'stopped (fault)'
      : c.state === 2 ? (c.paused ? 'paused' : `drying to ${c.target} °C, ${Math.floor(c.remaining / 60)}:${String(c.remaining % 60).padStart(2, '0')} left`)
      : c.state === 1 ? `humidity mode, drying to ${c.target} °C` : 'idle';
    api.vds = (v) => {
      v.chambers.forEach((c, i) => {
        shown[i].textContent = `${c.temp.toFixed(1)} °C (shows ${c.shown}), ${c.rh} % RH, ${state_(c)}`
          + `${c.humidityMode ? ', humidity mode on' : ''}; dried ${c.total} min in all`;
      });
      info.textContent = v.boot ? `In its bootloader (M14 says Boot): waiting for a firmware update` : `Firmware ${v.version}`;
    };
  }
}
