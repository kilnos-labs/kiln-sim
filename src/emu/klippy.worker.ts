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
import { addAd5x } from './ad5xworld.js';
import type { addAd5xIfs } from './ad5xifs.js';
import { readDisk, writeDisk, ADXL_DIRS, ADXL_KEEP, type DiskFiles } from './disk';
import { addPn532 } from './pn532.js';
import { U1_HEAD_PATHS } from './u1paths.js';
import { U1World } from './u1world.js';
import { U1QemuBoard } from './u1qemu.js';
import { U1Host, type U1Setup } from './u1host';
import type { U1Tag } from '../peripherals';
import { addVds } from './vds.js';
import { WasmBoard } from './wasmboard.js';
import { AdxlFeed, ADXL_PATH, chipOn } from './adxlfeed';
import type { DeltaGeometry } from '../sim/profiles';
import adxlWasm from '../mcu/wasm/adxl.wasm?url';
import adxlDict from '../mcu/wasm/adxl.dict?raw';

type TagImage = { uid: number[]; memory: Uint8Array };
// What the Peripherals card plugs into the printer's host: the config it
// adds (kiln-sim-peripherals.cfg, next to the printer's config), a card
// reader (a PN532, or with bridge: a LaneTag Bridge, a PN532 with a scale:
// grams on it), plugged in or not, a tag on it; a USB camera; a VDS dryer;
// the AD5X's IFS: its cable, its power, its spools (bit n: channel n+1)
export type VdsSetup = { path: string; socket: boolean; plugged: boolean; roomRh: number; rate: number; faults: string[] };
export type IfsSetup = { path: string; plugged: boolean; powered: boolean; spools: number; fault: string };
export type IfsLane = { lane: number; present: boolean; loaded: boolean; ranOut: boolean; tip: number; state: number; chan: number };
export type Peripherals = { cfg: string; reader?: { path: string; plugged: boolean; tag: TagImage | null; bridge?: boolean; weight?: number }; camera?: boolean; vds?: VdsSetup; ifs?: IfsSetup;
  // the V400's accelerometer board (an ADXL345 on USB) on the delta's effector: the emulated one
  // (start's usbBoard), or without it Klipper's code in WebAssembly (mcu/build.sh adxl); the
  // printer's files about it (its firmware's backup) from before
  adxl?: { delta: DeltaGeometry; files?: DiskFiles };
  // the U1: its top cover, its build plate, its lanes ('out', 'in', 'loaded') and the tag on each
  // spool (u1world.js, py/u1/host/spidev.py)
  u1?: U1Setup };

export type ToWorker =
  | { kind: 'start'; usbBoard?: { memory: WebAssembly.Memory; base: number; path: string; plugged: boolean }; boards: { memory: WebAssembly.Memory; base: number; path: string }[]; config: string; speed: number; origin: string; bundle?: string; bridge?: boolean; hostname?: string; printerName?: string; disk?: DiskFiles; packages?: string[]; peripherals?: Peripherals }
  | { kind: 'gcode'; line: string }
  | { kind: 'file'; name: string; text: string }
  | { kind: 'speed'; speed: number }
  | { kind: 'pause'; paused: boolean }
  // the printer host klippy's work is charged as (null: none)
  | { kind: 'host'; host: string | null }
  // the plug pulled: the disk as it is, and nothing more runs
  | { kind: 'power-off' }
  // the card reader plugged in or out, a tag laid on it or taken off
  | { kind: 'reader-plug'; on: boolean }
  | { kind: 'reader-tag'; tag: TagImage | null }
  | { kind: 'reader-weight'; grams: number }
  // a USB camera plugged in or out (Kiln's "camera" runtime feature)
  | { kind: 'camera'; on: boolean }
  // the VDS dryer plugged in or out, a chamber's fault, the room's humidity,
  // its clock against the printer's
  | { kind: 'vds-plug'; on: boolean }
  | { kind: 'vds-fault'; chamber: number; fault: string }
  | { kind: 'vds-room'; rh: number }
  | { kind: 'vds-rate'; rate: number }
  // the AD5X's IFS: its cable in or out, its power, what is wrong with it,
  // a channel's spool
  | { kind: 'ifs-plug'; on: boolean }
  | { kind: 'ifs-power'; on: boolean }
  | { kind: 'ifs-fault'; fault: string }
  | { kind: 'ifs-spool'; lane: number; on: boolean }
  // the U1's top cover and build plate, on or off; a lane's spool put in ('in', 'loaded'), taken
  // out ('out') or run out ('end'); the tag on a lane's spool
  | { kind: 'u1-hat'; on: boolean }
  | { kind: 'u1-plate'; on: boolean }
  | { kind: 'u1-lane'; lane: number; state: string }
  | { kind: 'u1-tag'; lane: number; tag: U1Tag | null }
  // a request to the printer's root agent (a file in its folder)
  | { kind: 'agent-request'; name: string };

export type FromWorker =
  | { kind: 'stage'; text: string }
  | { kind: 'log'; text: string }
  | { kind: 'response'; text: string }
  | { kind: 'status'; status: Record<string, Record<string, unknown>> }
  | { kind: 'exit'; result: string }
  | { kind: 'world'; events: number[][]; tool: number; log: string[]; fans?: number[]; lanes?: boolean[] }
  | { kind: 'disk'; files: DiskFiles }
  // klippy's load: its work here and as charged to the host (-1: none), per printer second
  | { kind: 'load'; here: number; host: number }
  // klippy wrote to the tag on the card reader: what it holds now
  | { kind: 'reader-write'; tag: TagImage }
  // the USB board's port came or went; what Kiln's check of the accelerometer board found, and the
  // files it keeps about it; a system job's output on the touchscreen (null: over)
  | { kind: 'usb-board'; on: boolean }
  | { kind: 'adxl-state'; json: string }
  | { kind: 'adxl-files'; files: DiskFiles }
  | { kind: 'screen-log'; title: string; line: string | null }
  // the VDS's chambers (twice a second while there is one)
  | { kind: 'vds'; view: VdsView }
  // the IFS's channels, and filament at the head's sensor (twice a second)
  | { kind: 'ifs'; lanes: IfsLane[]; head: boolean };

export type VdsView = { version: string; boot: boolean; fan: number; rate: number; roomRh: number; log: string[];
  chambers: { state: number; paused: boolean; temp: number; shown: number; rh: number; target: number;
              humidityMode: boolean; total: number; fault: string; remaining: number }[] };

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
let reader: ReturnType<typeof addPn532> | null = null; // the card reader (Peripherals)
let readerLater: { plugged?: boolean; tag?: TagImage | null; grams?: number } = {}; // ... before it is there
let vds: ReturnType<typeof addVds> | null = null; // the Flashforge VDS dryer (Peripherals)
let ifs: ReturnType<typeof addAd5xIfs> | null = null; // the AD5X's IFS (Peripherals)
const u1Host = new U1Host(); // the Snapmaker U1's SoC and its world (Peripherals)
let cameraOn: boolean | null = null; // a USB camera (null: not a Peripherals printer)
let accelOn = false; // an accelerometer Klipper can use
// Kiln's runtime features, as its probe-features writes them at start and
// when a camera or an accelerometer comes or goes (kiln-os board/flsunt1/probe-features)
function writeFeatures() {
  if (!pyFS || cameraOn === null) return;
  pyFS.mkdirTree('/run/kiln');
  pyFS.writeFile('/run/kiln/device-features.json',
    JSON.stringify({ camera: cameraOn, 'motion.accelerometer': accelOn }) + '\n');
}
// G-code files for klippy's virtual_sdcard: one folder with two names, /gcodes
// (py/config) and the printer's own (Kiln OS's configs)
const GCODES = '/home/klipper/printer_data/gcodes';
let pyFS: Parameters<typeof readDisk>[0] | null = null;
const pendingFiles: { name: string; text: string }[] = [];
function writeFile(name: string, text: string) {
  if (moonraker) upload(name, text);
  if (!pyFS) return pendingFiles.push({ name, text });
  pyFS.writeFile(`${GCODES}/${name}`, text);
}

async function start(m: Extract<ToWorker, { kind: 'start' }>) {
  const boards: { board: KilnBoard; path: string; usb?: (on: boolean) => void }[] =
    m.boards.map((b) => ({ board: new KilnBoard(b.memory, b.base), path: b.path }));
  board = boards[0].board;
  speed = m.speed;
  // (now, before what the card changes while the printer starts)
  if (m.peripherals?.u1) u1Host.set({ setup: m.peripherals.u1 });
  // the V400's accelerometer: its USB board, emulated or in WebAssembly
  let adxlChip: { setAccel(x: number, y: number, z: number): void } | null = null;
  if (m.usbBoard) {
    const usb = new KilnBoard(m.usbBoard.memory, m.usbBoard.base);
    boards.push({ board: usb, path: m.usbBoard.path, usb: (on) => post({ kind: 'usb-board', on }) });
    if (m.peripherals?.adxl) adxlChip = chipOn(usb);
  } else if (m.peripherals?.adxl) {
    const chip = adxlChip = await WasmBoard.create({
      name: 'adxl',
      factory: (await import('../mcu/wasm/adxl.mjs')).default,
      dict: JSON.parse(adxlDict),
      module: await WebAssembly.compileStreaming(fetch(adxlWasm)),
      log: (s: string) => post({ kind: 'log', text: `[adxl] ${s}` }),
    });
    boards.push({ board: chip as unknown as KilnBoard, path: ADXL_PATH });
    accelOn = true;
  }
  post({ kind: 'stage', text: 'Loading Python and klippy…' });
  const pyodideUrl = new URL('/pyodide/', m.origin).href;
  const { loadPyodide } = await import(/* @vite-ignore */ pyodideUrl + 'pyodide.mjs');
  const log = (text: string) => post({ kind: 'log', text });
  const py = await loadPyodide({ indexURL: pyodideUrl, stdout: log, stderr: log });
  await py.loadPackage(['cffi', 'jinja2', ...(m.packages ?? [])]);
  pyFS = py.FS;
  py.FS.mkdirTree(GCODES);
  py.FS.symlink(GCODES, '/gcodes');
  py.unpackArchive(await (await fetch(new URL(`/klippy/${m.bundle ?? 'klippy.zip'}`, m.origin))).arrayBuffer(), 'zip', { extractDir: '/' });
  // back on after a power cut: the disk as the plug left it
  if (m.disk) writeDisk(py.FS, m.disk);
  if (m.peripherals?.adxl?.files) writeDisk(py.FS, m.peripherals.adxl.files);
  for (const f of pendingFiles.splice(0)) writeFile(f.name, f.text);
  // the Peripherals card's: its config beside the printer's, the reader
  const cfgPath = m.config.slice(0, m.config.lastIndexOf('/') + 1) + 'kiln-sim-peripherals.cfg';
  if (m.peripherals?.cfg) py.FS.writeFile(cfgPath, m.peripherals.cfg);
  else if (py.FS.analyzePath(cfgPath).exists) py.FS.unlink(cfgPath);
  if (m.peripherals && cameraOn === null) cameraOn = !!m.peripherals.camera;
  writeFeatures();
  const r = m.peripherals?.reader;
  if (r) {
    reader = addPn532(py.FS, r.path, 40, (t: TagImage) =>
      post({ kind: 'reader-write', tag: { uid: t.uid, memory: t.memory.slice() } }),
      // the scale's clock is the printer's
      { bridge: !!r.bridge, now: () => board!.parkTime() / 1e6 });
    reader.setWeight(readerLater.grams ?? r.weight ?? 0);
    reader.setTag('tag' in readerLater ? readerLater.tag ?? null : r.tag);
    reader.plug(readerLater.plugged ?? r.plugged);
  }
  const b = board;
  const vs = m.peripherals?.vds;
  if (vs) {
    // its clock is the printer's
    vds = addVds(py.FS, vs.path, 42, { now: () => b.parkTime() / 1e9, roomRh: vs.roomRh, socket: vs.socket });
    vds.setRate(vs.rate);
    vs.faults.forEach((f, i) => vds!.setFault(i, f));
    vds.plug(vs.plugged);
    setInterval(() => {
      const view = vds!.view();
      for (const l of view.log) log(`VDS: ${l}`);
      post({ kind: 'vds', view });
    }, 500);
  }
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
  // the AD5X: its X switch and cutter on the toolhead board, its bed
  // weighing board
  const ad5xEboard = boards.find((x) => x.path === '/dev/kiln-ad5x-eboard')?.board;
  const ad5xAll = ad5xEboard ? addAd5x(py.FS, { main: b, eboard: ad5xEboard, ifs: m.peripherals?.ifs }) : undefined;
  const ad5x = ad5xAll?.world;
  const unit = ifs = ad5xAll?.ifs ?? null;
  if (unit) setInterval(() => post({ kind: 'ifs', lanes: unit.lanes(), head: unit.head }), 500);
  // the Snapmaker U1: its docks, coils and feeders between the boards (u1world.js)
  const u1Heads = U1_HEAD_PATHS.map((p) => boards.find((x) => x.path === p)?.board);
  const u1 = u1Heads.every(Boolean)
    ? new U1World({ main: new U1QemuBoard(b), heads: u1Heads.map((h) => new U1QemuBoard(h as KilnBoard)) }) : undefined;
  if (u1) {
    u1Host.attach(u1);
    setInterval(() => post({ kind: 'world', events: [], tool: u1.heldTool(), log: u1.log.splice(0), fans: u1.fans.slice(),
                             lanes: u1.lanes.slice() }), 100);
  }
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
    py, boards, files: {}, pace,
    // the accelerometer feels the effector's moves
    world: adxlChip ? new AdxlFeed(b, adxlChip, m.peripherals!.adxl!.delta) : world ?? ad5x ?? u1,
    ...(bridge ? { onApi: bridge.send, onKlippyStart: bridge.reset, fetchGcode } : {}),
    onResponse: (text: string) => post({ kind: 'response', text }),
    onStatus: (status: Record<string, Record<string, unknown>>) => post({ kind: 'status', status }),
    onKlippyLoad: (here: number, h: number) => post({ kind: 'load', here, host: h }),
  });
  // an add-on's HTTP to this printer's Moonraker (py/kiln_shims.py)
  const kh = (globalThis as unknown as { kilnHost: Record<string, unknown> }).kilnHost;
  kh.moonraker = moonraker?.href ?? null;
  // the V400's accelerometer board (py/kiln_adxl.py): whether it is plugged in as the printer
  // starts, what the check found (Klipper uses it with Kiln's firmware), the job's output
  kh.adxlPlugged = !!m.usbBoard?.plugged;
  kh.adxlNoChip = !!m.peripherals?.adxl && !m.usbBoard;
  kh.adxlState = (json: string) => {
    post({ kind: 'adxl-state', json });
    accelOn = JSON.parse(json).state === 'current';
    writeFeatures();
  };
  kh.adxlFiles = () => {
    if (!pyFS) return;
    const files = readDisk(pyFS, ADXL_DIRS);
    if (pyFS.analyzePath(ADXL_KEEP).exists) files.push([ADXL_KEEP, pyFS.readFile(ADXL_KEEP)]);
    post({ kind: 'adxl-files', files });
  };
  kh.screenLog = (title: string, line?: string | null) => post({ kind: 'screen-log', title, line: line ?? null });
  kh.httpFetch = async (url: string, method: string, headers: Record<string, string>,
                       body: Uint8Array | null, ms: number) => {
    const r = await fetch(url, { method, headers, body: body ?? undefined, signal: AbortSignal.timeout(ms) });
    return { status: r.status, body: new Uint8Array(await r.arrayBuffer()) };
  };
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
  } else if (m.kind === 'reader-plug') {
    if (reader) reader.plug(m.on); else readerLater.plugged = m.on;
  } else if (m.kind === 'reader-weight') {
    if (reader) reader.setWeight(m.grams); else readerLater.grams = m.grams;
  } else if (m.kind === 'reader-tag') {
    if (reader) reader.setTag(m.tag); else readerLater.tag = m.tag;
  } else if (m.kind === 'vds-plug') {
    vds?.plug(m.on);
  } else if (m.kind === 'vds-fault') {
    vds?.setFault(m.chamber, m.fault);
  } else if (m.kind === 'vds-room') {
    vds?.setRoomHumidity(m.rh);
  } else if (m.kind === 'vds-rate') {
    vds?.setRate(m.rate);
  } else if (m.kind === 'ifs-plug') {
    ifs?.plug(m.on);
  } else if (m.kind === 'ifs-power') {
    ifs?.setPower(m.on);
  } else if (m.kind === 'ifs-fault') {
    ifs?.setFault(m.fault);
  } else if (m.kind === 'ifs-spool') {
    ifs?.setSpool(m.lane, m.on);
  } else if (m.kind === 'u1-lane') {
    u1Host.set({ lane: m.lane, state: m.state });
  } else if (m.kind === 'u1-tag') {
    u1Host.set({ lane: m.lane, tag: m.tag });
  } else if (m.kind === 'u1-hat') {
    u1Host.set({ hat: m.on });
  } else if (m.kind === 'u1-plate') {
    u1Host.set({ plate: m.on });
  } else if (m.kind === 'agent-request') {
    if (pyFS) {
      pyFS.mkdirTree('/data/ad5x/kiln-update');
      pyFS.writeFile(`/data/ad5x/kiln-update/${m.name}`, 'flash\n');
    }
  } else if (m.kind === 'camera') {
    cameraOn = m.on;
    writeFeatures();
  } else if (m.kind === 'power-off') {
    dead = true;
    post({ kind: 'disk', files: pyFS ? readDisk(pyFS) : [] });
  }
};
