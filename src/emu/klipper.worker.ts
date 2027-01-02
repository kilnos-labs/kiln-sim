// A printer on Klipper's own MCU code, in a worker (klipperprinters.ts: the
// Creator 5 Pro, the AD5X, the M1D, the U1, the FLSun T1 and V400): its boards in WebAssembly (src/mcu/wasm/,
// WasmBoard), Kiln OS's klippy and config (the M1D, the U1: their own) (Pyodide, src/kiln/) in lockstep
// with them, and the printer around them (world.js, ad5xworld.js: motion,
// switches, tools or filament, probe, heaters). Everything runs on this thread, so the page
// needs no SharedArrayBuffer (no cross-origin isolation), only JSPI for
// klippy's greenlets.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import { WasmBoard } from './wasmboard.js';
import { setupKlippyHost } from './klippyhost.js';
import { KLIPPER_PRINTERS, type Filaments, type HandAction, type Hands, type Spool, type U1State, type World } from './klipperprinters';
import type { M1dPath } from './m1dfollow';
import { DEVICES, type KlipperPrinter } from './device.ts';
import { MoonShim } from './moonshim';
import { MoonStore, type StoreFS } from './moonstore.ts';
import { NOZZLE_FILE, nozzleConfig } from './nozzle.js';
import { readDisk, writeDisk, type DiskFiles } from './disk';

export type ToKlipper =
  | { kind: 'start'; printer: KlipperPrinter; pyodide: string; speed: number; motors: 'demo' | 'foc'; plantModel?: boolean; nozzle?: number | null; disk?: DiskFiles }
  | { kind: 'gcode'; line: string }
  | { kind: 'file'; name: string; text: string }
  | { kind: 'speed'; speed: number }
  | { kind: 'pause'; paused: boolean }
  // the build plate on the bed or taken off, by hand
  | { kind: 'plate'; on: boolean }
  // hands on a toolhead (klipperprinters.ts HandAction)
  | { kind: 'hand'; what: HandAction; tool: number; spool?: Spool }
  // the printer host klippy's work is charged as (null: none)
  | { kind: 'host'; host: string | null }
  // the plug pulled: the disk as it is, and nothing more runs
  | { kind: 'power-off' }
  // HelixScreen's WebSocket to Moonraker (src/helix/): a client opens,
  // sends a JSON-RPC frame, closes
  | { kind: 'moon'; client: number; op: 'open' | 'send' | 'close'; text?: string }
  // one of HelixScreen's HTTP requests to Moonraker (REST, files, thumbnails)
  | { kind: 'http'; id: number; method: string; url: string; contentType: string; body: Uint8Array }
  // a change made by hand on the Peripherals card (the M1D, the U1)
  | { kind: 'world-set'; change: Record<string, unknown> }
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
  // board's events, the tool held, its log; the AD5X's filaments
  | { kind: 'world'; time: number; position: number[]; angles: number[]; events: number[][]; path: number[][]; tool: number; log: string[]; filaments?: Filaments; hands?: Hands; m1d?: M1dPath; u1?: U1State }
  // Moonraker's side of a HelixScreen client: 'o' open, 'm' a frame, 'c' closed
  | { kind: 'moon'; client: number; ev: 'o' | 'm' | 'c'; text?: string }
  // its answer
  | { kind: 'http'; id: number; status: number; type: string; body: Uint8Array }
  // the head's last seconds, every lockstep step: [t s, x, y] (null before the world runs)
  | { kind: 'motion'; id: number; points: number[][] | null }
  | { kind: 'disk'; files: DiskFiles }
  // klippy's load: its work here and as charged to the host (-1: none), per printer second
  | { kind: 'load'; here: number; host: number };

// klippy's virtual_sdcard (the printer's config)
let gcodes = '';
// what the world keeps over a power cut (the M1D's nozzles, lanes and where
// its heads stand), a file of its own on the disk
const keptFile = () => `${gcodes.replace(/\/gcodes$/, '')}/.kiln-sim-world.json`;
let world: World | null = null;
const changesLater: Record<string, unknown>[] = []; // made by hand before it is up

const post = (m: FromKlipper) => (self as unknown as Worker).postMessage(m);
let host: { gcode(l: string): void; run(c: string, hostname?: string): Promise<unknown>; api(m: unknown): void; setChargeHost(h: string | null): void } | null = null;
const pending: string[] = [];
let plate = true, setPlate: ((on: boolean) => void) | null = null;
let hand: ((what: HandAction, tool: number, spool?: Spool) => void) | null = null;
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
  device: DEVICES.creator5pro, // until the page says which (start)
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
  pyFS.mkdirTree(gcodes);
  pyFS.writeFile(`${gcodes}/${name}`, text);
}

async function start(m: Extract<ToKlipper, { kind: 'start' }>) {
  speed = m.speed;
  const known = KLIPPER_PRINTERS[m.printer], printer = await known.own?.() ?? known;
  gcodes = printer.gcodes;
  store.setDevice(DEVICES[m.printer]);
  const log = (text: string) => post({ kind: 'log', text });
  const files = printer.boards(m.motors);
  post({ kind: 'stage', text: `Starting the ${files.length} boards…` });
  // (alike boards share a build)
  const modules = new Map([...new Set(files.map((b) => b.wasm))]
    .map((wasm) => [wasm, WebAssembly.compileStreaming(fetch(wasm))]));
  const boards = await Promise.all(files.map(async (b) => ({
    path: b.path,
    board: await WasmBoard.create({
      name: b.name, uuid: b.uuid,
      factory: (await b.load()).default as never,
      dict: JSON.parse((await b.dict()).default),
      module: (await modules.get(b.wasm))!,
      log: (s: string) => log(`[${b.name}] ${s}`),
    }),
  })));
  const mb = boards[0].board;
  main = mb;

  post({ kind: 'stage', text: 'Loading Python and klippy…' });
  const { loadPyodide } = await import(/* @vite-ignore */ m.pyodide + 'pyodide.mjs');
  const py = await loadPyodide({ indexURL: m.pyodide, stdout: log, stderr: log });
  await py.loadPackage(['cffi', 'jinja2', ...(printer.packages ?? [])]);
  py.unpackArchive(await (await fetch(printer.zip)).arrayBuffer(), 'zip', { extractDir: '/' });
  pyFS = py.FS;
  for (const [path, text] of Object.entries(await printer.files?.() ?? {})) {
    py.FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
    py.FS.writeFile(path, text);
  }
  if (m.nozzle) py.FS.writeFile(NOZZLE_FILE, nozzleConfig(m.nozzle));
  // back on after a power cut: the disk as the plug left it
  if (m.disk) writeDisk(py.FS, m.disk);
  for (const f of pendingFiles.splice(0)) writeFile(f.name, f.text);

  const kept = m.disk && py.FS.analyzePath(keptFile()).exists
    ? JSON.parse(py.FS.readFile(keptFile(), { encoding: 'utf8' })) : undefined;
  const made = await printer.world(boards.map((b) => b.board), !!m.plantModel, kept);
  const w = (world = made.world);
  for (const c of changesLater.splice(0)) w.set?.(c);
  recentMotion = (seconds) => w.recentMotion(seconds);
  setPlate = w.setPlate ?? null;
  setPlate?.(plate);
  hand = w.hand ?? null;
  let posted = 0;
  const postWorld = () => {
    posted = performance.now();
    post({
      kind: 'world', time: mb.parkTime() / 1e9, position: w.position(), angles: w.angles(),
      events: w.events(), path: w.takePath(), tool: w.tool(), log: w.log.splice(0),
      filaments: w.filaments?.(), hands: w.hands?.(), m1d: w.m1d?.(), u1: w.u1?.(),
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
    py, boards, devices: made.devices, can: made.can, files: {}, pace, world: w,
    onResponse: (text: string) => post({ kind: 'response', text }),
    onStatus: (status: Record<string, Record<string, unknown>>) => post({ kind: 'status', status }),
    onKlippyLoad: (here: number, h: number) => post({ kind: 'load', here, host: h }),
    onApi,
  });
  for (const l of pending.splice(0)) host.gcode(l);
  host.setChargeHost(chargeHost);
  post({ kind: 'stage', text: '' });
  host.run(printer.config, printer.hostname).then(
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
  } else if (m.kind === 'plate') {
    plate = m.on;
    setPlate?.(plate);
  } else if (m.kind === 'hand') {
    hand?.(m.what, m.tool, m.spool);
  } else if (m.kind === 'host') {
    chargeHost = m.host;
    host?.setChargeHost(chargeHost);
  } else if (m.kind === 'world-set') {
    if (world) world.set?.(m.change);
    else changesLater.push(m.change);
  } else if (m.kind === 'power-off') {
    dead = true;
    if (pyFS && world?.keep) pyFS.writeFile(keptFile(), JSON.stringify(world.keep()));
    post({ kind: 'disk', files: pyFS ? readDisk(pyFS) : [] });
  }
};
