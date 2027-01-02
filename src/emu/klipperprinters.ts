// The printers klipper.worker.ts can run: each one's boards (Klipper's own
// MCU code in WebAssembly), its klippy and config, and the world around
// them. Only the chosen printer's files are fetched.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { WasmBoard } from './wasmboard.js';
import type { CanBus } from './canbus.js';
import type { KlipperPrinter } from './device.ts';
import type { M1dPath } from './m1dfollow';
import { M1D_BOARDS } from './m1dworld.js';
import { U1_HEAD_PATHS } from './u1paths.js';
import type { U1Change } from './u1host';
import c5Zip from '../kiln/klippy.zip?url';
import c5MainWasm from '../mcu/wasm/main.wasm?url';
import c5FocWasm from '../mcu/wasm/main-foc.wasm?url';
import c5EboardWasm from '../mcu/wasm/eboard.wasm?url';
import c5HeaterWasm from '../mcu/wasm/heater.wasm?url';
import c5LevelWasm from '../mcu/wasm/level.wasm?url';
import adZip from '../kiln/klippy-ad5x.zip?url';
import adMainWasm from '../mcu/wasm/ad5x-main.wasm?url';
import adEboardWasm from '../mcu/wasm/ad5x-eboard.wasm?url';
import adIfsWasm from '../mcu/wasm/ad5x-ifs.wasm?url';
import flsunZip from '../kiln/klippy-flsun.zip?url';
import flsunWasm from '../mcu/wasm/flsun-main.wasm?url';
import m1dZip from '../m1d/klippy.zip?url';
import m1dBridgeWasm from '../m1d/m1d-bridge.wasm?url';
import m1dF407Wasm from '../m1d/m1d-f407.wasm?url';
import m1dF103Wasm from '../m1d/m1d-f103.wasm?url';
import u1Zip from '../u1/klippy.zip?url';
import u1MainWasm from '../u1/u1-main.wasm?url';
import u1HeadWasm from '../u1/u1-head.wasm?url';

export interface BoardFiles {
  name: string;
  /** klippy's device for it (the config's serial:); without one it is on the CAN bus */
  path?: string;
  /** its id on the CAN bus (the config's canbus_uuid:) */
  uuid?: string;
  load: () => Promise<{ default: unknown }>;
  dict: () => Promise<{ default: string }>;
  wasm: string;
}

/** The filament's way, for the 3D view (the AD5X) */
export interface Filaments {
  tips: (number | null)[];
  used: number[];
  tubes: number[];
}

/** What the worker asks of a printer's world */
export interface World {
  update(): void;
  /** one board, but no run longer than a lockstep step (klippyhost.js) */
  stepwise?: boolean;
  position(): number[];
  takePath(): number[][];
  recentMotion(seconds: number): number[][];
  log: string[];
  /** the motors' angles, rad */
  angles(): number[];
  /** the toolhead board's events, where the page counts the extruder's steps */
  events(): number[][];
  tool(): number;
  filaments?(): Filaments;
  /** the M1D: where its two heads have been since the last call, its docks and lanes */
  m1d?(): M1dPath;
  /** the U1: its top cover's fans (rpm), filament at each head's switch */
  u1?(): U1State;
  /** a change made by hand on the page's Peripherals card (the M1D, the U1), or the filament at an FLSun's sensor */
  set?(change: Record<string, unknown>): void;
  /** what a power cut leaves as it is, for the next start's `kept` */
  keep?(): unknown;
  /** the build plate on or off the bed (the Creator 5's bowl is under it) */
  setPlate?(on: boolean): void;
  /** somebody's hands on a toolhead (the Creator 5's docks: world.js hand()) */
  hand?(what: HandAction, tool: number, spool?: Spool): void;
  hands?(): Hands;
}
export interface U1State { fans: number[]; lanes: boolean[] }
/** What a hand does with a toolhead */
export type HandAction = 'take' | 'back' | 'wipe' | 'smear' | 'out' | 'in' | 'cut' | 'pull' | 'feed';
export interface Spool { color: number; type: string }
export interface Hands {
  inHand: number[]; nozzleOut: number[]; dirty: number[]; temps: number[]; note: string;
  /** each toolhead's filament (c5filament.js state()) */
  filaments: { strand: boolean; cut: boolean; spool: Spool | null; melt: number; type: string; old: number }[];
}

export interface KlipperPrinterSetup {
  /** klippy, its config and what they need, unpacked at / */
  zip: string;
  /** klippy's config, and where its virtual_sdcard looks */
  config: string;
  gcodes: string;
  /** the host's name, where its klippy looks at it */
  hostname?: string;
  /** Files the zip hasn't got (path: text), put in place before the disk a power cut left */
  files?: () => Promise<Record<string, string>>;
  /** Pyodide packages its klippy imports beyond cffi and jinja2 */
  packages?: string[];
  /** The same printer on its owner's own files, when they are here */
  own?: () => Promise<KlipperPrinterSetup | null>;
  boards: (motors: 'demo' | 'foc') => BoardFiles[];
  world: (boards: WasmBoard[], plantModel: boolean, kept?: unknown) => Promise<{ world: World; can?: CanBus; devices?: { path: string; answer(line: string): string }[] }>;
}

// where Kiln OS's image has them (py/stage_kiln.sh)
const KILN = { config: '/home/klipper/printer_data/config/printer.cfg', gcodes: '/home/klipper/printer_data/gcodes' };

const creator5pro: KlipperPrinterSetup = {
  zip: c5Zip,
  ...KILN,
  // the main board: demo (Kiln's glue on ideal motors, the default) or foc
  // (SimpleFOC, stage C, the motor plant: mcu/build.sh)
  boards: (motors) => [
    motors === 'foc'
      ? { name: 'main', path: '/dev/ttyS2', load: () => import('../mcu/wasm/main-foc.mjs'), wasm: c5FocWasm, dict: () => import('../mcu/wasm/main.dict?raw') }
      : { name: 'main', path: '/dev/ttyS2', load: () => import('../mcu/wasm/main.mjs'), wasm: c5MainWasm, dict: () => import('../mcu/wasm/main.dict?raw') },
    { name: 'eboard', path: '/dev/ttyS5', load: () => import('../mcu/wasm/eboard.mjs'), wasm: c5EboardWasm, dict: () => import('../mcu/wasm/eboard.dict?raw') },
    { name: 'heater', path: '/dev/ttyS4', load: () => import('../mcu/wasm/heater.mjs'), wasm: c5HeaterWasm, dict: () => import('../mcu/wasm/heater.dict?raw') },
    { name: 'level', path: '/dev/ttyS7', load: () => import('../mcu/wasm/level.mjs'), wasm: c5LevelWasm, dict: () => import('../mcu/wasm/level.dict?raw') },
  ],
  async world([main, eboard, heater, level], plantModel) {
    const [{ C5World }, { C5Thermal }] = await Promise.all([import('./world.js'), import('./thermal.js')]);
    main.setPlantModel(plantModel);
    const w = new C5World({ main, eboard, heater, level, thermal: new C5Thermal({ heater, main }), probe: true, forward: true, path: true, wear: true });
    return {
      world: {
        update: () => w.update(), position: () => w.position(), takePath: () => w.takePath(),
        recentMotion: (s) => w.recentMotion(s), log: w.log,
        angles: () => main.motorAngles(), events: () => w.takeEboardEvents(), tool: () => w.heldTool(),
        setPlate: (on) => w.setPlate(on),
        hand: (what, tool, spool) => { w.hand(what, tool, spool); }, hands: () => w.hands(),
      },
    };
  },
};

const ad5x: KlipperPrinterSetup = {
  zip: adZip,
  ...KILN,
  boards: () => [
    { name: 'ad5x-main', path: '/dev/ttyS2', load: () => import('../mcu/wasm/ad5x-main.mjs'), wasm: adMainWasm, dict: () => import('../mcu/wasm/ad5x-main.dict?raw') },
    { name: 'ad5x-eboard', path: '/dev/ttyS5', load: () => import('../mcu/wasm/ad5x-eboard.mjs'), wasm: adEboardWasm, dict: () => import('../mcu/wasm/ad5x-eboard.dict?raw') },
    { name: 'ad5x-ifs', path: '/dev/ttyS4', load: () => import('../mcu/wasm/ad5x-ifs.mjs'), wasm: adIfsWasm, dict: () => import('../mcu/wasm/ad5x-ifs.dict?raw') },
  ],
  async world([main, eboard, ifs]) {
    const { AD5XWorld } = await import('./ad5xklipper.js');
    const w = new AD5XWorld({ main, eboard, ifs, path: true });
    return {
      world: {
        update: () => w.update(), position: () => w.position(), takePath: () => w.takePath(),
        recentMotion: (s) => w.recentMotion(s), log: w.log,
        angles: () => w.angles(), events: () => [], tool: () => 0, filaments: () => w.filament.state(),
      },
      devices: [{ path: '/dev/ttyS7', answer: (l) => w.weigh(l) }],
    };
  },
};

// The Sovol M1D on Sovol's own Klipper, from its published source, with this
// repository's config (py/m1d/stage_m1d.sh makes src/m1d/). Its seven boards
// are three builds, on a CAN bus
const M1D_BUILDS: Record<string, Pick<BoardFiles, 'load' | 'wasm' | 'dict'>> = {
  bridge: { load: () => import('../m1d/m1d-bridge.mjs'), wasm: m1dBridgeWasm, dict: () => import('../m1d/m1d-bridge.dict?raw') },
  f407: { load: () => import('../m1d/m1d-f407.mjs'), wasm: m1dF407Wasm, dict: () => import('../m1d/m1d-f407.dict?raw') },
  f103: { load: () => import('../m1d/m1d-f103.mjs'), wasm: m1dF103Wasm, dict: () => import('../m1d/m1d-f103.dict?raw') },
};
const M1D_CONFIG = '/home/sovol/printer_data/config';
const m1d: KlipperPrinterSetup = {
  zip: m1dZip,
  config: `${M1D_CONFIG}/printer.cfg`,
  gcodes: '/home/sovol/printer_data/gcodes',
  packages: ['numpy'],
  async files() {
    const cfg = import.meta.glob<string>('../../py/m1d/config/*.cfg', { query: '?raw', import: 'default' });
    return Object.fromEntries(await Promise.all(Object.entries(cfg)
      .map(async ([path, load]) => [`${M1D_CONFIG}/${path.slice(path.lastIndexOf('/') + 1)}`, await load()])));
  },
  // the owner's printer, staged in public/m1d/: never on kilnos.org or in a
  // build (vite.public.js), so fetched by name, not imported
  async own() {
    if (import.meta.env.VITE_SITE === '1') return null;
    const at = new URL(`${import.meta.env.BASE_URL}m1d/`, self.location.origin).href;
    // (a dev server answers a file it hasn't got with the page itself)
    const r = await fetch(`${at}BUILD.txt`, { cache: 'no-store' }).catch(() => null);
    if (!r?.ok || !(await r.text()).startsWith('m1d-')) return null;
    return {
      ...m1d,
      zip: `${at}klippy.zip`,
      files: undefined,
      boards: () => M1D_BOARDS.map(({ name, build, uuid }) => ({
        name, uuid,
        load: () => import(/* @vite-ignore */ `${at}m1d-${build}.mjs`),
        wasm: `${at}m1d-${build}.wasm`,
        dict: async () => ({ default: await (await fetch(`${at}m1d-${build}.dict`)).text() }),
      })),
    };
  },
  boards: () => M1D_BOARDS.map(({ name, build, uuid }) => ({ name, uuid, ...M1D_BUILDS[build] })),
  async world(boards, _plant, kept) {
    const [{ M1dWorld }, { CanBus }] = await Promise.all([import('./m1dworld.js'), import('./canbus.js')]);
    const can = new CanBus(boards);
    const byName = Object.fromEntries(boards.map((b, i) => [M1D_BOARDS[i].name, b]));
    const w = new M1dWorld({ boards: byName, can, kept: kept as object | undefined });
    return {
      can,
      world: {
        update: () => w.update(), log: w.log, angles: () => w.angles(),
        position: () => [w.pos.x, w.pos.y, w.gap()],
        // (the page follows both heads: m1d())
        takePath: () => [], recentMotion: () => [], events: () => [], tool: () => (w.head === null ? 0 : w.head + 1),
        m1d: () => w.takeTrail() as unknown as M1dPath, set: (change) => w.set(change), keep: () => w.keep(),
      },
    };
  },
};

// The FLSun T1 and V400: one mainboard and one build of its firmware for
// both, on Kiln's klippy with this repository's config of each (FLSun's
// stock pins and limits): no Kiln OS release has them yet
const flsun = (printer: 'flsunt1' | 'flsunv400', cfg: () => Promise<{ default: string }>): KlipperPrinterSetup => ({
  zip: flsunZip,
  ...KILN,
  async files() {
    const [config, macros] = await Promise.all([cfg(), import('../../py/config/flsun-print.cfg?raw')]);
    return {
      [KILN.config]: config.default.replace('path: /gcodes', `path: ${KILN.gcodes}`),
      // (the config includes kiln-sim-*.cfg next to it)
      [KILN.config.replace('printer.cfg', 'kiln-sim-print.cfg')]: macros.default,
    };
  },
  boards: () => [
    { name: 'flsun-main', path: '/dev/kiln', load: () => import('../mcu/wasm/flsun-main.mjs'), wasm: flsunWasm, dict: () => import('../mcu/wasm/flsun-main.dict?raw') },
  ],
  async world([board]) {
    const { DeltaWorld } = await import('./deltaworld.js');
    const w = new DeltaWorld({ board, printer, path: true });
    return {
      world: {
        stepwise: w.stepwise,
        update: () => w.update(), position: () => w.position(), takePath: () => w.takePath(),
        recentMotion: (s) => w.recentMotion(s), log: w.log,
        angles: () => w.angles(), events: () => [], tool: () => 0, set: (change) => w.set(change),
      },
    };
  },
});
const flsunt1 = flsun('flsunt1', () => import('../../py/config/t1-stage-b.cfg?raw'));
const flsunv400 = flsun('flsunv400', () => import('../../py/config/v400-stage-b.cfg?raw'));

// The Snapmaker U1 on Snapmaker's own Klipper, from its published source, with
// its config (py/u1/stage_u1_wasm.sh makes src/u1/): the main board and four
// toolheads, two builds
const U1_DATA = '/home/lava/printer_data';
const u1: KlipperPrinterSetup = {
  zip: u1Zip,
  config: `${U1_DATA}/config/printer.cfg`,
  gcodes: `${U1_DATA}/gcodes`,
  hostname: 'lava',
  packages: ['numpy', 'cryptography'],
  boards: () => [
    { name: 'main', path: '/dev/kiln', load: () => import('../u1/u1-main.mjs'), wasm: u1MainWasm, dict: () => import('../u1/u1-main.dict?raw') },
    ...U1_HEAD_PATHS.map((path, i) => (
      { name: `e${i}`, path, load: () => import('../u1/u1-head.mjs'), wasm: u1HeadWasm, dict: () => import('../u1/u1-head.dict?raw') })),
  ],
  async world([main, ...heads], _plant, kept) {
    const [{ U1World }, { U1Host }] = await Promise.all([import('./u1world.js'), import('./u1host')]);
    const w = new U1World({ main, heads, kept: kept as object | undefined }), host = new U1Host();
    host.attach(w, !!kept);
    return {
      world: {
        update: () => w.update(), position: () => w.position(), takePath: () => w.takePath(),
        recentMotion: (s) => w.recentMotion(s), log: w.log,
        angles: () => w.angles(), events: () => [], tool: () => w.heldTool(),
        u1: () => ({ fans: w.fans.slice(), lanes: w.lanes.slice() }),
        set: (change) => host.set(change as U1Change), keep: () => w.keep(),
      },
    };
  },
};

export const KLIPPER_PRINTERS: Record<KlipperPrinter, KlipperPrinterSetup> = { creator5pro, ad5x, m1d, flsunt1, flsunv400, u1 };
