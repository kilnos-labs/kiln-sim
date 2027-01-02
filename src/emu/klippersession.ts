// Start a printer on Klipper's own MCU code (klipper.worker.ts): its boards, klippy and the printer around them, all in one worker. No
// SharedArrayBuffer: it runs on any page, cross-origin isolated or not,
// in a browser with JSPI (klippy's greenlets suspend through it).
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { FromKlipper, ToKlipper } from './klipper.worker';
import type { KlipperPrinter } from './device.ts';
import type { HandAction, Spool } from './klipperprinters.ts';
import type { Status } from '../sim/moonraker';
import type { DiskFiles } from './disk';

export interface KlipperSessionOptions {
  printer: KlipperPrinter;
  pyodide: string;             // where Pyodide is served (URL, ending in /)
  speed: number;               // printer seconds per wall second, at most (as fast as it goes when it can't)
  motors?: 'demo' | 'foc';     // the main board: ideal motors (default) or SimpleFOC and stage C on a motor plant
  plantModel?: boolean;        // foc: the plant as Kiln's own model instead of the fast one
  nozzle?: number | null;      // the nozzle size it starts with, mm (nozzle.js); null: its config's
  disk?: DiskFiles;            // back on after a power cut: the disk as the plug left it (disk.ts)
  onStage?: (s: string) => void;
  onKlippyLoad?: (here: number, host: number) => void; // klippy's load (klippyhost.js)
  onLog?: (s: string) => void;
  onResponse?: (s: string) => void;
  onStatus?: (st: Status) => void;
  onExit?: (r: string) => void;
  onWorld?: (w: Extract<FromKlipper, { kind: 'world' }>) => void;
}

/** Moonraker's side of a HelixScreen client: 'o' open, 'm' a JSON-RPC frame, 'c' closed */
export type MoonEvent = { client: number; ev: 'o' | 'm' | 'c'; text?: string };

export interface KlipperSession {
  gcode(line: string): void;
  addFile(name: string, text: string): void;  // into klippy's virtual_sdcard
  setSpeed(speed: number): void;
  setPaused(paused: boolean): void;
  /** The build plate on the bed or taken off (the Creator 5) */
  setPlate(on: boolean): void;
  /** Hands on a toolhead (the Creator 5) */
  hand(what: HandAction, tool: number, spool?: Spool): void;
  /** Charge klippy's work to the printer's clock as on this host ('t1', 'v400'), or not */
  setHost(host: string | null): void;
  /** A change made by hand on the Peripherals card (the M1D: m1dworld.js, set(); the U1: u1host.ts) */
  setWorld(change: Record<string, unknown>): void;
  /** Pull the plug: the disk as it is (the session is dead after) */
  powerOff(): Promise<DiskFiles>;
  /** HelixScreen's WebSocket to Moonraker (moonshim.ts in the worker) */
  moon(client: number, op: 'open' | 'send' | 'close', text?: string): void;
  /** Where Moonraker's events for HelixScreen go */
  onMoon: ((e: MoonEvent) => void) | null;
  /** One of HelixScreen's HTTP requests to Moonraker */
  http(method: string, url: string, contentType: string, body: Uint8Array): Promise<{ status: number; type: string; body: Uint8Array }>;
  /**
   * The head's last `seconds`, every lockstep step (2 ms of printer time):
   * [t s, x, y]; null while the printer starts, or when it doesn't answer
   */
  recentMotion(seconds: number): Promise<number[][] | null>;
}

/** Can this browser run it? (klippy needs JSPI: WebAssembly.Suspending) */
export function klipperSupported(): boolean {
  return typeof WebAssembly !== 'undefined' && 'Suspending' in WebAssembly && 'promising' in WebAssembly;
}

export function startKlipperSession(o: KlipperSessionOptions): KlipperSession {
  const worker = new Worker(new URL('./klipper.worker.ts', import.meta.url), { type: 'module' });
  const send = (m: ToKlipper) => worker.postMessage(m);
  let session: KlipperSession;
  const httpWaiting = new Map<number, (r: { status: number; type: string; body: Uint8Array }) => void>();
  let httpId = 1;
  const motionWaiting = new Map<number, (points: number[][] | null) => void>();
  let motionId = 1;
  let onDisk: ((f: DiskFiles) => void) | null = null;
  worker.onmessage = (e: MessageEvent<FromKlipper>) => {
    const m = e.data;
    if (m.kind === 'stage') o.onStage?.(m.text);
    else if (m.kind === 'log') o.onLog?.(m.text);
    else if (m.kind === 'response') o.onResponse?.(m.text);
    else if (m.kind === 'status') o.onStatus?.(m.status);
    else if (m.kind === 'exit') o.onExit?.(m.result);
    else if (m.kind === 'world') o.onWorld?.(m);
    else if (m.kind === 'moon') session.onMoon?.(m);
    else if (m.kind === 'http') { httpWaiting.get(m.id)?.(m); httpWaiting.delete(m.id); }
    else if (m.kind === 'motion') { motionWaiting.get(m.id)?.(m.points); motionWaiting.delete(m.id); }
    else if (m.kind === 'disk') onDisk?.(m.files);
    else if (m.kind === 'load') o.onKlippyLoad?.(m.here, m.host);
  };
  worker.onerror = (e) => o.onExit?.(`could not start: ${e.message}`);
  send({ kind: 'start', printer: o.printer, pyodide: o.pyodide, speed: o.speed, motors: o.motors ?? 'demo', plantModel: !!o.plantModel, nozzle: o.nozzle, disk: o.disk });
  session = {
    gcode: (line) => send({ kind: 'gcode', line }),
    addFile: (name, text) => send({ kind: 'file', name, text }),
    setSpeed: (speed) => send({ kind: 'speed', speed }),
    setPaused: (paused) => send({ kind: 'pause', paused }),
    setPlate: (on) => send({ kind: 'plate', on }),
    hand: (what, tool, spool) => send({ kind: 'hand', what, tool, spool }),
    setHost: (host) => send({ kind: 'host', host }),
    setWorld: (change) => send({ kind: 'world-set', change }),
    powerOff: () => new Promise((resolve) => {
      onDisk = (files) => { worker.terminate(); resolve(files); };
      send({ kind: 'power-off' });
    }),
    moon: (client, op, text) => send({ kind: 'moon', client, op, text }),
    onMoon: null,
    http: (method, url, contentType, body) => new Promise((resolve) => {
      const id = httpId++;
      httpWaiting.set(id, resolve);
      worker.postMessage({ kind: 'http', id, method, url, contentType, body } satisfies ToKlipper);
    }),
    recentMotion: (seconds) => new Promise((resolve) => {
      const id = motionId++;
      motionWaiting.set(id, resolve);
      send({ kind: 'motion', id, seconds });
      // a worker that never started (or is stuck) doesn't answer
      setTimeout(() => { if (motionWaiting.delete(id)) resolve(null); }, 5000);
    }),
  };
  return session;
}
