// Klippy (Pyodide) in lockstep with the emulated board, in a worker: the
// page's rendering doesn't delay klippy's turns. The board itself runs on
// QEMU's threads; this worker reaches its bridge through the shared wasm
// memory the page hands over.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import { KilnBoard } from './kilnboard.js';
import { setupKlippyHost } from './klippyhost.js';
import { C5World } from './world.js';
import { readDisk, writeDisk, type DiskFiles } from './disk';

export type ToWorker =
  | { kind: 'start'; boards: { memory: WebAssembly.Memory; base: number; path: string }[]; config: string; speed: number; origin: string; bridge?: boolean; hostname?: string; printerName?: string; disk?: DiskFiles }
  | { kind: 'gcode'; line: string }
  | { kind: 'file'; name: string; text: string }
  | { kind: 'speed'; speed: number }
  | { kind: 'pause'; paused: boolean }
  // the printer host klippy's work is charged as (null: none)
  | { kind: 'host'; host: string | null }
  // the plug pulled: the disk as it is, and nothing more runs
  | { kind: 'power-off' };

export type FromWorker =
  | { kind: 'stage'; text: string }
  | { kind: 'log'; text: string }
  | { kind: 'response'; text: string }
  | { kind: 'status'; status: Record<string, Record<string, unknown>> }
  | { kind: 'exit'; result: string }
  | { kind: 'world'; events: number[][]; tool: number; log: string[] }
  | { kind: 'disk'; files: DiskFiles }
  // klippy's load: its work here and as charged to the host (-1: none), per printer second
  | { kind: 'load'; here: number; host: number };

const post = (m: FromWorker) => (self as unknown as Worker).postMessage(m);
let host: {
  gcode(l: string): void; run(c: string, hostname?: string): Promise<unknown>;
  api(msg: unknown): void; apiReset(): void; setChargeHost(h: string | null): void;
} | null = null;
let moonraker: URL | null = null; // a real Moonraker's HTTP API (server/), when bridged
const pending: string[] = [];
let speed = 1; // printer seconds per wall second, at most
let paused = false; // the simulation held: klippy waits, so the boards do
let dead = false; // the plug pulled
let chargeHost: string | null = null; // the printer host klippy is charged as
let base = { wall: 0, emu: 0 };
let board: KilnBoard | null = null; // the main board (its clock for the pace)
// G-code files for klippy's virtual_sdcard (py/config: path /gcodes)
let pyFS: Parameters<typeof readDisk>[0] | null = null;
const pendingFiles: { name: string; text: string }[] = [];
function writeFile(name: string, text: string) {
  if (moonraker) upload(name, text);
  if (!pyFS) return pendingFiles.push({ name, text });
  pyFS.mkdirTree('/gcodes');
  pyFS.writeFile('/gcodes/' + name, text);
}

async function start(m: Extract<ToWorker, { kind: 'start' }>) {
  const boards = m.boards.map((b) => ({ board: new KilnBoard(b.memory, b.base), path: b.path }));
  board = boards[0].board;
  speed = m.speed;
  post({ kind: 'stage', text: 'Loading Python and klippy…' });
  const pyodideUrl = new URL('/pyodide/', m.origin).href;
  const { loadPyodide } = await import(/* @vite-ignore */ pyodideUrl + 'pyodide.mjs');
  const log = (text: string) => post({ kind: 'log', text });
  const py = await loadPyodide({ indexURL: pyodideUrl, stdout: log, stderr: log });
  await py.loadPackage(['cffi', 'jinja2']);
  pyFS = py.FS;
  py.FS.mkdirTree('/gcodes');
  py.unpackArchive(await (await fetch(new URL('/klippy/klippy.zip', m.origin))).arrayBuffer(), 'zip', { extractDir: '/' });
  // back on after a power cut: the disk as the plug left it
  if (m.disk) writeDisk(py.FS, m.disk);
  for (const f of pendingFiles.splice(0)) writeFile(f.name, f.text);
  const b = board;
  base = { wall: performance.now(), emu: b.parkTime() / 1e9 };
  const pace = async (to: number) => {
    if (dead) await new Promise(() => {}); // off: never again
    if (paused) {
      while (paused) await new Promise((r) => setTimeout(r, 50));
      base = { wall: performance.now(), emu: to };
    }
    const now = performance.now();
    const wait = base.wall + ((to - base.emu) * 1000) / speed - now;
    if (wait > 1) await new Promise((r) => setTimeout(r, Math.min(wait, 1000)));
    else if (wait < -250) base = { wall: now, emu: to }; // behind: don't bank the lost time
  };
  // the printer around the boards: the switches the head trips, the tool
  // changer; the toolhead board's events go to the page from here
  const eboard = boards.find((x) => x.path === '/dev/kiln-eboard')?.board;
  const heater = boards.find((x) => x.path === '/dev/kiln-heater')?.board;
  const world = eboard ? new C5World({ main: b, eboard, heater, forward: true }) : undefined;
  if (world) {
    setInterval(() => post({ kind: 'world', events: world.takeEboardEvents(), tool: world.heldTool(),
                             log: world.log.splice(0) }), 50);
  }
  // a real Moonraker on this klippy, through server/bridge.py
  const bridge = m.bridge ? openBridge(m.origin, () => nameIt(m.printerName)) : null;
  if (bridge) {
    moonraker = new URL('/moonraker/', m.origin);
    for (const f of pendingFiles) upload(f.name, f.text);
  }
  host = await setupKlippyHost({
    py, boards, files: {}, pace, world,
    ...(bridge ? { onApi: bridge.send, onKlippyStart: bridge.reset, fetchGcode } : {}),
    onResponse: (text: string) => post({ kind: 'response', text }),
    onStatus: (status: Record<string, Record<string, unknown>>) => post({ kind: 'status', status }),
    onKlippyLoad: (here: number, h: number) => post({ kind: 'load', here, host: h }),
  });
  for (const l of pending.splice(0)) host.gcode(l);
  host.setChargeHost(chargeHost);
  post({ kind: 'stage', text: '' });
  host.run(m.config, m.hostname).then(
    (r) => post({ kind: 'exit', result: String(r) }),
    (e) => post({ kind: 'exit', result: `error: ${e}` }));
}

// A file dropped on the page goes to Moonraker too, so its clients list it
function upload(name: string, text: string) {
  const form = new FormData();
  form.append('file', new Blob([text]), name);
  fetch(new URL('server/files/upload', moonraker!), { method: 'POST', body: form })
    .catch((e) => post({ kind: 'log', text: `upload of ${name} to Moonraker: ${e}` }));
}
async function fetchGcode(name: string): Promise<Uint8Array | null> {
  const path = name.split('/').map(encodeURIComponent).join('/');
  const r = await fetch(new URL('server/files/gcodes/' + path, moonraker!));
  return r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
}

// This printer's name where Moonraker's clients keep it (Mainsail's and
// Fluidd's namespaces; HelixScreen reads them too): one Moonraker serves
// every printer, so each tab names its own when Moonraker connects
function nameIt(name?: string) {
  if (!name || !moonraker) return;
  for (const [namespace, key] of [['mainsail', 'general.printername'], ['fluidd', 'general.instanceName']])
    fetch(new URL('server/database/item', moonraker), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ namespace, key, value: name }),
    }).catch((e) => post({ kind: 'log', text: `naming the printer in Moonraker: ${e}` }));
}

// The bridge to a real Moonraker (server/bridge.py, on the page's server at
// /kiln-bridge/): Moonraker's messages to klippy's API server, its answers
// back, each ending in 0x03 as on klippy's socket. Tried again every 5 s
// while it isn't there; a tab another one took it from leaves it.
function openBridge(origin: string, onMoonraker: () => void) {
  let ws: WebSocket | null = null;
  const url = new URL('/kiln-bridge/', origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  let partial = new Uint8Array(0);
  const connect = () => {
    const w = new WebSocket(url);
    w.binaryType = 'arraybuffer';
    w.onopen = () => { ws = w; post({ kind: 'log', text: 'bridge: connected' }); };
    w.onmessage = (e) => {
      if (typeof e.data === 'string') {
        // a Moonraker connection began or ended: either way, a fresh client
        if (e.data === 'open' || e.data === 'close') { partial = new Uint8Array(0); host?.apiReset(); }
        if (e.data === 'open') onMoonraker();
        return;
      }
      const chunk = new Uint8Array(e.data as ArrayBuffer);
      const all = new Uint8Array(partial.length + chunk.length);
      all.set(partial);
      all.set(chunk, partial.length);
      let start = 0;
      for (let i = 0; i < all.length; i++) {
        if (all[i] !== 3) continue;
        const text = dec.decode(all.subarray(start, i));
        start = i + 1;
        try { host?.api(JSON.parse(text)); } catch { post({ kind: 'log', text: `bridge: not JSON: ${text.slice(0, 80)}` }); }
      }
      partial = all.slice(start);
    };
    w.onclose = (e) => {
      if (ws === w) { ws = null; host?.apiReset(); }
      if (e.reason === 'another tab took over') {
        post({ kind: 'log', text: 'bridge: another tab has the real Moonraker now; reload this one to take it back' });
        return;
      }
      setTimeout(connect, 5000);
    };
  };
  connect();
  return {
    send: (msg: unknown) => { if (ws?.readyState === WebSocket.OPEN) ws.send(enc.encode(JSON.stringify(msg) + '\x03')); },
    reset: () => { if (ws?.readyState === WebSocket.OPEN) ws.send('reset'); },
  };
}

self.onmessage = (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  if (m.kind === 'start') start(m).catch((err) => post({ kind: 'exit', result: `could not start: ${err}` }));
  else if (m.kind === 'gcode') {
    if (host) host.gcode(m.line);
    else pending.push(m.line);
  } else if (m.kind === 'file') {
    writeFile(m.name, m.text);
  } else if (m.kind === 'speed') {
    speed = m.speed;
    if (board) base = { wall: performance.now(), emu: board.parkTime() / 1e9 };
  } else if (m.kind === 'pause') {
    paused = m.paused;
  } else if (m.kind === 'host') {
    chargeHost = m.host;
    host?.setChargeHost(chargeHost);
  } else if (m.kind === 'power-off') {
    dead = true;
    post({ kind: 'disk', files: pyFS ? readDisk(pyFS) : [] });
  }
};
