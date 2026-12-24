// Start the emulated printer: the board (QEMU in wasm, a firmware image)
// on the page, and klippy (Pyodide) in lockstep on its clock in a worker.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import { KilnBoard, LOCKSTEP } from './kilnboard.js';
import type { FromWorker, IfsLane, Peripherals, ToWorker, VdsView } from './klippy.worker';
import type { Status } from '../sim/moonraker';
import type { DiskFiles } from './disk';

const QEMU_JS = '/qemu/qemu-system-arm.js';

export interface SessionOptions {
  image: string;               // the main board's firmware image (URL)
  machine?: string;            // the main board's QEMU machine (default kiln-c5-mainboard)
  boards?: { machine: string; image: string; path: string }[]; // the printer's other MCUs
  config: string;              // klippy's config, a path in the bundle
  speed: number;               // printer seconds per wall second, at most (as fast as it goes when it can't)
  bridge?: boolean;            // serve klippy's API to a real Moonraker (server/bridge.py), when it runs
  hostname?: string;           // klippy's host name (what Moonraker and HelixScreen see)
  printerName?: string;        // the name Moonraker's clients show (bridged only)
  disk?: DiskFiles;            // back on after a power cut: the disk as the plug left it (disk.ts)
  peripherals?: Peripherals;   // the Peripherals card's: what is plugged in
  onTagWrite?: (tag: { uid: number[]; memory: Uint8Array }) => void; // klippy wrote the reader's tag
  onVds?: (v: VdsView) => void; // the VDS dryer's chambers, twice a second
  onIfs?: (lanes: IfsLane[], head: boolean) => void; // the AD5X's IFS: its channels, twice a second
  onStage?: (s: string) => void;
  onKlippyLoad?: (here: number, host: number) => void; // klippy's load (klippyhost.js)
  onLog?: (s: string) => void;
  onResponse?: (s: string) => void;
  onStatus?: (st: Status) => void;
  onExit?: (r: string) => void;
  // the world (world.js): the toolhead board's events, the tool held, its log
  onWorld?: (w: { events: number[][]; tool: number; log: string[] }) => void;
}

export interface Session {
  board: KilnBoard;            // the main board
  boards: Record<string, KilnBoard>; // every MCU, by machine name
  gcode(line: string): void;
  addFile(name: string, text: string): void;  // into klippy's virtual_sdcard
  time(): number;              // the printer's time (s)
  setSpeed(speed: number): void;
  setPaused(paused: boolean): void;
  /** Charge klippy's work to the printer's clock as on this host ('t1', 'v400'), or not */
  setHost(host: string | null): void;
  /** The card reader plugged in or out (Peripherals) */
  plugReader(on: boolean): void;
  /** A tag laid on the card reader (null: taken off) */
  setTag(tag: { uid: number[]; memory: Uint8Array } | null): void;
  /** A USB camera plugged in or out (Peripherals) */
  setCamera(on: boolean): void;
  /** Grams on the LaneTag Bridge's scale (Peripherals) */
  setWeight(grams: number): void;
  /** The VDS dryer plugged in or out (Peripherals) */
  plugVds(on: boolean): void;
  /** A VDS chamber's fault (src/emu/vds.js FAULTS, '' none) */
  setVdsFault(chamber: number, fault: string): void;
  /** The room's humidity (%) around the VDS */
  setVdsRoom(rh: number): void;
  /** The VDS's clock against the printer's (1: real time) */
  setVdsRate(rate: number): void;
  /** The AD5X's IFS: its cable in or out */
  plugIfs(on: boolean): void;
  /** ... powered or not */
  setIfsPower(on: boolean): void;
  /** ... a spool in or out of a channel (1-4) */
  setIfsSpool(lane: number, on: boolean): void;
  /** Pull the plug: the disk as it is (the session is dead after) */
  powerOff(): Promise<DiskFiles>;
}

export async function startSession(o: SessionOptions): Promise<Session> {
  if (!crossOriginIsolated) throw new Error('the page is not cross-origin isolated (COOP/COEP)');
  o.onStage?.('Starting the emulated board…');
  const qemuUrl = new URL(QEMU_JS, location.href);
  const factory = (await import(/* @vite-ignore */ qemuUrl.href)).default;
  // one QEMU per MCU: the main board first, then the others
  const specs = [{ machine: o.machine ?? 'kiln-c5-mainboard', image: o.image, path: '/dev/kiln' }, ...(o.boards ?? [])];
  const all: { board: KilnBoard; path: string }[] = [];
  for (const spec of specs) {
    const firmware = new Uint8Array(await (await fetch(spec.image)).arrayBuffer());
    const bd: KilnBoard = await KilnBoard.boot({
      factory, firmware, flags: LOCKSTEP, machine: spec.machine,
      instantiate: (imports: WebAssembly.Imports) =>
        WebAssembly.instantiateStreaming(fetch(new URL('qemu-system-arm.wasm', qemuUrl)), imports),
      log: (s: string) => console.log(`[${spec.machine}]`, s),
    });
    all.push({ board: bd, path: spec.path });
  }
  const board = all[0].board;

  const worker = new Worker(new URL('./klippy.worker.ts', import.meta.url), { type: 'module' });
  const send = (m: ToWorker) => worker.postMessage(m);
  worker.onmessage = (e: MessageEvent<FromWorker>) => {
    const m = e.data;
    if (m.kind === 'stage') o.onStage?.(m.text);
    else if (m.kind === 'log') o.onLog?.(m.text);
    else if (m.kind === 'response') o.onResponse?.(m.text);
    else if (m.kind === 'status') o.onStatus?.(m.status);
    else if (m.kind === 'exit') o.onExit?.(m.result);
    else if (m.kind === 'world') o.onWorld?.(m);
    else if (m.kind === 'disk') onDisk?.(m.files);
    else if (m.kind === 'load') o.onKlippyLoad?.(m.here, m.host);
    else if (m.kind === 'reader-write') o.onTagWrite?.(m.tag);
    else if (m.kind === 'vds') o.onVds?.(m.view);
    else if (m.kind === 'ifs') o.onIfs?.(m.lanes, m.head);
  };
  let onDisk: ((f: DiskFiles) => void) | null = null;
  send({ kind: 'start', boards: all.map((b) => ({ memory: b.board.memory, base: b.board.base, path: b.path })),
         config: o.config, speed: o.speed, origin: location.origin,
         bridge: o.bridge, hostname: o.hostname, printerName: o.printerName, disk: o.disk,
         peripherals: o.peripherals });
  return {
    board,
    boards: Object.fromEntries(specs.map((sp, i) => [sp.machine, all[i].board])),
    gcode: (line) => send({ kind: 'gcode', line }),
    addFile: (name, text) => send({ kind: 'file', name, text }),
    time: () => board.parkTime() / 1e9,
    setSpeed: (speed) => send({ kind: 'speed', speed }),
    setPaused: (paused) => send({ kind: 'pause', paused }),
    setHost: (host) => send({ kind: 'host', host }),
    plugReader: (on) => send({ kind: 'reader-plug', on }),
    setTag: (tag) => send({ kind: 'reader-tag', tag }),
    setCamera: (on) => send({ kind: 'camera', on }),
    setWeight: (grams) => send({ kind: 'reader-weight', grams }),
    plugVds: (on) => send({ kind: 'vds-plug', on }),
    setVdsFault: (chamber, fault) => send({ kind: 'vds-fault', chamber, fault }),
    setVdsRoom: (rh) => send({ kind: 'vds-room', rh }),
    setVdsRate: (rate) => send({ kind: 'vds-rate', rate }),
    plugIfs: (on) => send({ kind: 'ifs-plug', on }),
    setIfsPower: (on) => send({ kind: 'ifs-power', on }),
    setIfsSpool: (lane, on) => send({ kind: 'ifs-spool', lane, on }),
    powerOff: () => new Promise((resolve) => {
      onDisk = (files) => { worker.terminate(); resolve(files); };
      send({ kind: 'power-off' });
    }),
  };
}
