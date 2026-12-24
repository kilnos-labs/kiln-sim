// The Creator 5 Pro on Klipper's own MCU code, in a worker: its three
// boards in WebAssembly (src/mcu/wasm/, WasmBoard), Kiln OS's klippy and
// config (Pyodide, src/kiln/klippy.zip) in lockstep with them, and the
// printer around them (world.js: motion, switches, tool changer, probe;
// thermal.js: the heaters). Everything runs on this thread, so the page
// needs no SharedArrayBuffer (no cross-origin isolation), only JSPI for
// klippy's greenlets.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import { WasmBoard } from './wasmboard.js';
import { setupKlippyHost } from './klippyhost.js';
import { C5World } from './world.js';
import { C5Thermal } from './thermal.js';
import { MoonShim } from './moonshim';
import { MoonStore, type StoreFS } from './moonstore.ts';
import klippyZip from '../kiln/klippy.zip?url';
import mainWasm from '../mcu/wasm/main.wasm?url';
import mainFocWasm from '../mcu/wasm/main-foc.wasm?url';
import eboardWasm from '../mcu/wasm/eboard.wasm?url';
import heaterWasm from '../mcu/wasm/heater.wasm?url';
import mainDict from '../mcu/wasm/main.dict?raw';
import eboardDict from '../mcu/wasm/eboard.dict?raw';
import heaterDict from '../mcu/wasm/heater.dict?raw';
import { readDisk, writeDisk, type DiskFiles } from './disk';

export type ToKlipper =
  | { kind: 'start'; pyodide: string; speed: number; motors: 'demo' | 'foc'; plantModel?: boolean; disk?: DiskFiles }
  | { kind: 'gcode'; line: string }
  | { kind: 'file'; name: string; text: string }
  | { kind: 'speed'; speed: number }
  | { kind: 'pause'; paused: boolean }
  // the printer host klippy's work is charged as (null: none)
  | { kind: 'host'; host: string | null }
  // the plug pulled: the disk as it is, and nothing more runs
  | { kind: 'power-off' }
  // HelixScreen's WebSocket to Moonraker (src/helix/): a client opens,
  // sends a JSON-RPC frame, closes
  | { kind: 'moon'; client: number; op: 'open' | 'send' | 'close'; text?: string }
  // one of HelixScreen's HTTP requests to Moonraker (REST, files, thumbnails)
  | { kind: 'http'; id: number; method: string; url: string; contentType: string; body: Uint8Array }
  // the head's last seconds (the page's motor model)
  | { kind: 'motion'; id: number; seconds: number };

export type FromKlipper =
  | { kind: 'stage'; text: string }
  | { kind: 'log'; text: string }
  | { kind: 'response'; text: string }
  | { kind: 'status'; status: Record<string, Record<string, unknown>> }
  | { kind: 'exit'; result: string }
  // the printer, every 50 ms of wall time: the head (world X, Y, Z), the
  // main board's motor angles (rad), the printer's time, the toolhead
  // board's events, the tool held, its log
  | { kind: 'world'; time: number; position: number[]; angles: number[]; events: number[][]; path: number[][]; tool: number; log: string[] }
  // Moonraker's side of a HelixScreen client: 'o' open, 'm' a frame, 'c' closed
  | { kind: 'moon'; client: number; ev: 'o' | 'm' | 'c'; text?: string }
  // its answer
  | { kind: 'http'; id: number; status: number; type: string; body: Uint8Array }
  // the head's last seconds, every lockstep step: [t s, x, y] (null before the world runs)
  | { kind: 'motion'; id: number; points: number[][] | null }
  | { kind: 'disk'; files: DiskFiles }
  // klippy's load: its work here and as charged to the host (-1: none), per printer second
  | { kind: 'load'; here: number; host: number };

// the config as the image has it (py/stage_kiln.sh)
const CONFIG = '/home/klipper/printer_data/config/printer.cfg';
// klippy's virtual_sdcard (Kiln's printer.cfg)
const GCODES = '/home/klipper/printer_data/gcodes';

const post = (m: FromKlipper) => (self as unknown as Worker).postMessage(m);
let host: { gcode(l: string): void; run(c: string): Promise<unknown>; api(m: unknown): void; setChargeHost(h: string | null): void } | null = null;
const pending: string[] = [];
let recentMotion: ((seconds: number) => number[][]) | null = null;
let speed = 1; // printer seconds per wall second, at most
let paused = false; // the simulation held: klippy waits, so the boards do
let dead = false; // the plug pulled
let chargeHost: string | null = null; // the printer host klippy is charged as
let base = { wall: 0, emu: 0 };
let main: WasmBoard | null = null;
let pyFS: Parameters<typeof readDisk>[0] | null = null;
const pendingFiles: { name: string; text: string }[] = [];

// Moonraker for HelixScreen (moonshim.ts): one per client, on klippy's API
// connection (/dev/kiln-api), and what Moonraker keeps for all of them
// (moonstore.ts: database, history, queue, power...). Requests carry ids of
// their own; the rest of what klippy sends are the subscriptions' messages
const moons = new Map<number, MoonShim>();
const apiWaiting = new Map<number, { resolve(r: Record<string, unknown>): void; reject(e: Error): void }>();
let apiId = 1;
function apiCall(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!host) return Promise.reject(new Error('Klippy Disconnected'));
  const id = apiId++;
  return new Promise((resolve, reject) => {
    apiWaiting.set(id, { resolve, reject });
    host!.api({ id, method, params });
  });
}
// Moonraker (or its host) going away, as HelixScreen asked: the clients are
// dropped and reconnect (wasm_ws_client's backoff); a reboot also restarts
// klippy and keeps them out a few seconds, a shutdown until the page reloads
let refuseUntil = 0;
const store = new MoonStore({
  api: apiCall,
  get fs() { return pyFS as unknown as StoreFS | null; },
  hostEvent(kind) {
    for (const [id, shim] of moons) {
      shim.close();
      if (id !== 0) post({ kind: 'moon', client: id, ev: 'c' });
    }
    moons.clear();
    if (kind === 'reboot') {
      refuseUntil = Date.now() + 6000;
      post({ kind: 'log', text: '[sim] HelixScreen rebooted the printer host: klippy restarts, back in a few seconds' });
      void apiCall('gcode/firmware_restart', {}).catch(() => {});
    } else if (kind === 'shutdown') {
      refuseUntil = Infinity;
      post({ kind: 'log', text: '[sim] HelixScreen shut the printer host down: reload the page to turn it on' });
    }
  },
});
function onApi(msg: Record<string, unknown>) {
  const id = msg.id as number | undefined;
  if (id !== undefined && apiWaiting.has(id)) {
    const w = apiWaiting.get(id)!;
    apiWaiting.delete(id);
    if (msg.error) w.reject(new Error(String((msg.error as { message?: string }).message ?? 'klippy error')));
    else w.resolve((msg.result ?? {}) as Record<string, unknown>);
    return;
  }
  if (store.klippyPush(msg)) return;
  for (const m of moons.values()) if (m.klippyPush(msg)) return;
}
// klippy's state for the clients (Moonraker's klippy notifications):
// klippy's own info, each second while a client is open. A request that
// goes unanswered (klippy restarting) counts as startup
setInterval(() => {
  if (!moons.size || !host) return;
  const t = setTimeout(() => store.klippyState('startup'), 3000);
  apiCall('info', {}).then((r) => { clearTimeout(t); store.klippyState(String(r.state ?? 'startup')); },
                           () => { clearTimeout(t); store.klippyState('startup'); });
}, 1000);
function moonMessage(m: Extract<ToKlipper, { kind: 'moon' }>) {
  if (m.op === 'open') {
    moons.get(m.client)?.close();
    if (Date.now() < refuseUntil) { post({ kind: 'moon', client: m.client, ev: 'c' }); return; }
    const shim = new MoonShim(store, (text) => post({ kind: 'moon', client: m.client, ev: 'm', text }), `moon${m.client}`);
    moons.set(m.client, shim);
    post({ kind: 'moon', client: m.client, ev: 'o' });
  } else if (m.op === 'send') {
    void moons.get(m.client)?.handle(m.text ?? '');
  } else {
    moons.get(m.client)?.close();
    moons.delete(m.client);
  }
}

// HelixScreen's HTTP requests: a Moonraker client of their own (no
// subscriptions; its changes reach the WebSocket clients through the store)
function restShim(): MoonShim {
  let s = moons.get(0);
  if (!s) moons.set(0, (s = new MoonShim(store, () => {}, 'rest')));
  return s;
}
async function httpMessage(m: Extract<ToKlipper, { kind: 'http' }>) {
  if (Date.now() < refuseUntil) {
    (self as unknown as Worker).postMessage({ kind: 'http', id: m.id, status: 0, type: 'text/plain', body: new Uint8Array() } satisfies FromKlipper);
    return;
  }
  const r = await restShim().rest(m.method, m.url, m.contentType, m.body)
    .catch((e) => ({ status: 500, type: 'text/plain', body: new TextEncoder().encode(String(e)) }));
  (self as unknown as Worker).postMessage({ kind: 'http', id: m.id, ...r } satisfies FromKlipper, [r.body.buffer as ArrayBuffer]);
}

function writeFile(name: string, text: string) {
  if (!pyFS) return pendingFiles.push({ name, text });
  pyFS.mkdirTree(GCODES);
  pyFS.writeFile(`${GCODES}/${name}`, text);
}

// The main board: demo (Kiln's glue on ideal motors, the default) or foc
// (SimpleFOC, stage C, the motor plant: mcu/build.sh). Only the one used
// is fetched
const MAIN = {
  demo: { load: () => import('../mcu/wasm/main.mjs'), wasm: mainWasm },
  foc: { load: () => import('../mcu/wasm/main-foc.mjs'), wasm: mainFocWasm },
};
const boardsFor = (motors: 'demo' | 'foc') => [
  { name: 'main', path: '/dev/ttyS2', ...MAIN[motors], dict: mainDict },
  { name: 'eboard', path: '/dev/ttyS5', load: () => import('../mcu/wasm/eboard.mjs'), wasm: eboardWasm, dict: eboardDict },
  { name: 'heater', path: '/dev/ttyS4', load: () => import('../mcu/wasm/heater.mjs'), wasm: heaterWasm, dict: heaterDict },
];

async function start(m: Extract<ToKlipper, { kind: 'start' }>) {
  speed = m.speed;
  const log = (text: string) => post({ kind: 'log', text });
  post({ kind: 'stage', text: 'Starting the three boards…' });
  const boards = await Promise.all(boardsFor(m.motors).map(async (b) => ({
    path: b.path,
    board: await WasmBoard.create({
      name: b.name,
      factory: (await b.load()).default,
      dict: JSON.parse(b.dict),
      module: await WebAssembly.compileStreaming(fetch(b.wasm)),
      log: (s: string) => log(`[${b.name}] ${s}`),
    }),
  })));
  const [mb, eboard, heater] = boards.map((b) => b.board);
  main = mb;
  mb.setPlantModel(!!m.plantModel);

  post({ kind: 'stage', text: 'Loading Python and klippy…' });
  const { loadPyodide } = await import(/* @vite-ignore */ m.pyodide + 'pyodide.mjs');
  const py = await loadPyodide({ indexURL: m.pyodide, stdout: log, stderr: log });
  await py.loadPackage(['cffi', 'jinja2']);
  py.unpackArchive(await (await fetch(klippyZip)).arrayBuffer(), 'zip', { extractDir: '/' });
  pyFS = py.FS;
  // back on after a power cut: the disk as the plug left it
  if (m.disk) writeDisk(py.FS, m.disk);
  for (const f of pendingFiles.splice(0)) writeFile(f.name, f.text);

  const thermal = new C5Thermal({ heater, main: mb });
  const world = new C5World({ main: mb, eboard, heater, thermal, probe: true, forward: true, path: true });
  recentMotion = (seconds) => world.recentMotion(seconds);
  let posted = 0;
  const postWorld = () => {
    posted = performance.now();
    post({
      kind: 'world', time: mb.parkTime() / 1e9, position: world.position(), angles: mb.motorAngles(),
      events: world.takeEboardEvents(), path: world.takePath(), tool: world.heldTool(), log: world.log.splice(0),
    });
  };
  setInterval(() => { if (performance.now() - posted >= 40) postWorld(); }, 50);

  base = { wall: performance.now(), emu: mb.parkTime() / 1e9 };
  // The printer at speed x wall time when it can keep up. Behind (it
  // can't go that fast), the run never waits on a timer, so the world posts
  // (setInterval above) and the page's messages (G-code, speed) would wait:
  // about every frame, the world posted from here and a yield (a
  // MessageChannel: no setTimeout clamp) for the page's messages
  const tick = new MessageChannel();
  let yielded = performance.now();
  const yieldNow = () => new Promise<void>((r) => { tick.port1.onmessage = () => r(); tick.port2.postMessage(0); });
  const pace = async (to: number) => {
    if (dead) await new Promise(() => {}); // off: never again
    if (paused) {
      while (paused) await new Promise((r) => setTimeout(r, 50));
      base = { wall: performance.now(), emu: to };
    }
    const now = performance.now();
    const wait = base.wall + ((to - base.emu) * 1000) / speed - now;
    if (wait > 1) {
      await new Promise((r) => setTimeout(r, Math.min(wait, 1000)));
      yielded = performance.now();
      return;
    }
    // behind: don't bank the lost time (the printer would then run above
    // speed to catch up)
    if (wait < -250) base = { wall: now, emu: to };
    if (now - yielded >= 16) {
      if (now - posted >= 50) postWorld();
      await yieldNow();
      yielded = performance.now();
    }
  };
  host = await setupKlippyHost({
    py, boards, files: {}, pace, world,
    onResponse: (text: string) => post({ kind: 'response', text }),
    onStatus: (status: Record<string, Record<string, unknown>>) => post({ kind: 'status', status }),
    onKlippyLoad: (here: number, h: number) => post({ kind: 'load', here, host: h }),
    onApi,
  });
  for (const l of pending.splice(0)) host.gcode(l);
  host.setChargeHost(chargeHost);
  post({ kind: 'stage', text: '' });
  host.run(CONFIG).then(
    (r) => post({ kind: 'exit', result: String(r) }),
    (e) => post({ kind: 'exit', result: `error: ${e}` }));
}

self.onmessage = (e: MessageEvent<ToKlipper>) => {
  const m = e.data;
  if (m.kind === 'start') start(m).catch((err) => post({ kind: 'exit', result: `could not start: ${err}` }));
  else if (m.kind === 'gcode') {
    if (host) host.gcode(m.line);
    else pending.push(m.line);
  } else if (m.kind === 'moon') {
    moonMessage(m);
  } else if (m.kind === 'http') {
    void httpMessage(m);
  } else if (m.kind === 'file') {
    writeFile(m.name, m.text);
  } else if (m.kind === 'motion') {
    post({ kind: 'motion', id: m.id, points: recentMotion ? recentMotion(m.seconds) : null });
  } else if (m.kind === 'speed') {
    speed = m.speed;
    if (main) base = { wall: performance.now(), emu: main.parkTime() / 1e9 };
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
