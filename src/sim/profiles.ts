// The simulated printers. Dimensions, motion limits and heater PIDs follow
// Kiln OS's configs (klipper/creator5/creator5.cfg, klipper/ad5x/ad5x.cfg); the thermal
// models are rough figures for a plausible heat-up, not measurements.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { HeaterModel } from './heater';
import type { Limits } from './planner';
import { U1_HEAD_PATHS } from '../emu/u1paths.js';

export interface PrinterProfile {
  id: string;
  name: string;
  kinematics: 'corexy' | 'delta';
  // a delta's geometry (Klipper's [printer] and [stepper_*] values)
  delta?: DeltaGeometry;
  // emulated only: its board (the deltas)
  board?: EmulatedBoard;
  min: [number, number, number];
  max: [number, number, number];
  limits: Limits;
  homingSpeed: [number, number, number];
  // where each axis homes to (its endstop's position)
  endstop: [number, number, number];
  // The held tool's G-code offset (Klipper's homing_origin, as Kiln sets it
  // with SET_GCODE_OFFSET when a tool is picked up): G-code Z = machine Z - z
  toolOffset?: [number, number, number];
  // Klipper's [safe_z_home]: Z homes with the nozzle at xy (mm/s speeds)
  safeZHome?: { xy: [number, number]; speed: number; zHop: number; zHopSpeed: number };
  // Z moves the bed (both printers: the bed drops as the print grows)
  extruder: HeaterModel;
  bed: HeaterModel;
  // motors: CoreXY A/B (X+Y, X-Y) and Z
  rotationDistance: { ab: number; z: number };
  fullSteps: number;
  microsteps: number;
  // Open-loop speed cap of Kiln's motor control (docs/creator5/klipper.md); 0 = none
  speedCap: number;
  screen: { w: number; h: number };
  // the bed's middle, when it isn't halfway to the axes' maximums
  bedCenter?: [number, number];
  // its HelixScreens on the server (server/docker-compose.yml), when not the
  // ones for its panel size: /helixscreen/<version>/<helixPanel>/. They are
  // set to this printer: HelixScreen keeps the printer it was set to, and
  // the panel-size ones are another printer's. null: none runs for it
  helixPanel?: string | null;
  // A tool changer the simulation runs (T0-Tn): where each tool parks
  // (Klipper's xy_park_position), how far in front of its dock the head
  // lines up, and the speed it goes there at (mm/s)
  toolChanger?: { docks: [number, number][]; approach: number; speed: number };
}

export interface DeltaGeometry {
  radius: number;        // delta_radius
  arm: number;           // arm_length
  angles: [number, number, number]; // the towers' angles (deg), A B C
  endstopZ: number;      // position_endstop: the nozzle's Z with the carriages at the top
  printRadius: number;
}

// An emulated printer's board: the QEMU machine, the flash image and the
// klippy config the page starts
export interface EmulatedBoard {
  machine: string;
  image: string;
  config: string;
  // Kiln OS's own config for this printer (?config=kiln, when py/stage.sh
  // staged it: py/kiln_flsun_config.py); the same as config: the only one
  kilnConfig?: string;
  // klippy's host name: the stock one, which HelixScreen knows the printer by
  hostname?: string;
  // the printer's other MCUs (the AD5X's toolhead board), each on its own
  // emulated board, klippy's serial for it at path
  // (name: which of several alike boards, QEMU's -name)
  boards?: { machine: string; image: string; path: string; name?: string }[];
  // klippy's tree for this printer, a zip in public/klippy/ (default
  // klippy.zip, Kiln's): the U1's is Snapmaker's (py/u1/stage_u1.sh)
  bundle?: string;
  // Pyodide packages its klippy imports beyond cffi and jinja2
  packages?: string[];
}

const nozzle = (maxTemp: number, pid: HeaterModel['pid']): HeaterModel => ({
  name: 'extruder',
  ambient: 25,
  heatRate: 4.0, // C/s at full power when cold
  lossRate: 0.009,
  maxTemp,
  pid,
});

export const PROFILES: PrinterProfile[] = [
  {
    id: 'creator5pro',
    name: 'Flashforge Creator 5 Pro',
    kinematics: 'corexy',
    min: [-5, -5, -10],
    max: [310, 260, 270],
    // klipper/creator5/creator5.cfg
    limits: {
      maxVelocity: 230,
      maxAccel: 5000,
      squareCornerVelocity: 9,
      maxZVelocity: 20,
      maxZAccel: 300,
    },
    homingSpeed: [40, 40, 5],
    endstop: [0, 0, 0],
    // klipper/creator5/probe-common.cfg: Z homes on the toolhead's probe pin
    safeZHome: { xy: [130, 130], speed: 100, zHop: 10, zHopSpeed: 3 },
    // Z 0 is the probe pin; a tool's nozzle hangs its drop below it (DIM.drop
    // in src/emu/c5docks.js, the view's number), so Kiln's tool offset puts
    // G-code Z 0 at the nozzle: the simulation holds T0 throughout
    toolOffset: [0, 0, 3],
    extruder: nozzle(310, { kp: 24.142, ki: 4.299, kd: 33.895 }),
    bed: {
      name: 'heater_bed',
      ambient: 25,
      heatRate: 0.9,
      lossRate: 0.006,
      maxTemp: 130,
      pid: { kp: 32.79, ki: 4.97, kd: 54.118 },
    },
    rotationDistance: { ab: 40.318, z: 8 / 2.4 },
    fullSteps: 200,
    microsteps: 16,
    speedCap: 219.5,
    screen: { w: 800, h: 480 },
  },
  {
    id: 'ad5x',
    name: 'Flashforge AD5X',
    kinematics: 'corexy',
    // emulated: Kiln OS's own firmware on both boards (kiln-ad5x-mainboard,
    // kiln-ad5x-eboard) under its own config (py/kiln_ad5x_config.py); no
    // bare-hardware config. Kiln OS's host name for it
    board: {
      machine: 'kiln-ad5x-mainboard', image: '/fw/ad5x-mainboard.bin',
      config: '/config/ad5x-kiln.cfg', kilnConfig: '/config/ad5x-kiln.cfg', hostname: 'ad5x',
      boards: [{ machine: 'kiln-ad5x-eboard', image: '/fw/ad5x-eboard.bin', path: '/dev/kiln-ad5x-eboard' }],
    },
    min: [-20, -20, -10],
    max: [225, 232, 220],
    // klipper/ad5x/ad5x.cfg
    limits: {
      maxVelocity: 600,
      maxAccel: 20000,
      squareCornerVelocity: 25,
      maxZVelocity: 25,
      maxZAccel: 500,
    },
    homingSpeed: [50, 50, 20],
    endstop: [220, 220, 220],
    extruder: nozzle(350, { kp: 20.651, ki: 1.48, kd: 72.021 }),
    bed: {
      name: 'heater_bed',
      ambient: 25,
      heatRate: 1.1,
      lossRate: 0.007,
      maxTemp: 130,
      pid: { kp: 32.79, ki: 4.97, kd: 54.118 },
    },
    rotationDistance: { ab: 40, z: 8 },
    fullSteps: 200,
    microsteps: 16,
    speedCap: 0,
    screen: { w: 800, h: 480 },
    // the 800x480 ones are the Creator 5's
    helixPanel: 'ad5x',
    // the bed is 220 square from 0 (the axes reach past it: the cutter, the purge box)
    bedCenter: [110, 110],
  },
  {
    // Snapmaker U1: Snapmaker's lava/printer.cfg (u1-klipper 2.1.0)
    id: 'u1',
    // emulated (?engine=emulated&printer=u1): the main board and the four
    // toolhead boards (qemu/hw/arm/kiln_u1.c) under Snapmaker's own klippy
    // (py/u1/stage_u1.sh)
    board: {
      machine: 'kiln-u1-main', image: '/fw/u1-main.bin', config: '/config/u1/printer.cfg', hostname: 'lava',
      bundle: 'u1.zip', packages: ['numpy', 'cryptography'],
      // the toolheads over USB (Snapmaker's own build), at their by-path names
      boards: U1_HEAD_PATHS.map((path, i) => ({ machine: 'kiln-u1-head', image: '/fw/u1-head.bin', path, name: `e${i}` })),
    },
    name: 'Snapmaker U1',
    kinematics: 'corexy',
    min: [0, 0, -6],
    max: [271, 335, 275],
    limits: {
      maxVelocity: 500,
      maxAccel: 20000,
      squareCornerVelocity: 8,
      maxZVelocity: 20,
      maxZAccel: 500,
    },
    homingSpeed: [80, 80, 20],
    // X and Y home sensorless at 0; Z homes with the bed down at its max
    endstop: [0, 0, 275],
    // its four heads park at the back (xy_park_position), the head lines
    // up 40 mm in front of the dock first
    toolChanger: {
      docks: [[35, 332.2], [102.7, 332.2], [170.2, 332.2], [237.7, 332.2]],
      approach: 40,
      speed: 300,
    },
    extruder: nozzle(300, { kp: 22.2, ki: 1.08, kd: 114 }),
    bed: {
      name: 'heater_bed',
      ambient: 25,
      heatRate: 1.1,
      lossRate: 0.006,
      maxTemp: 110,
      pid: { kp: 54.03, ki: 0.73, kd: 1000 },
    },
    rotationDistance: { ab: 40, z: 8 },
    fullSteps: 200,
    microsteps: 16,
    speedCap: 0,
    screen: { w: 480, h: 320 },
    // no HelixScreen on the server for it
    helixPanel: null,
    // the build plate: 270 x 270 from 0 (Y goes on to the docks)
    bedCenter: [135, 135],
  },
];

// The FLSun T1 (a delta), for the emulated firmware only (the simulated
// printer moves a CoreXY with a bed in Z): FLSun's stock printer.cfg
// (firmware 1.0.9.8) and factory calibration, as the kiln-flsun-t1 machine builds it
export const FLSUN_T1: PrinterProfile = {
  id: 'flsunt1',
  name: 'FLSun T1',
  kinematics: 'delta',
  delta: {
    radius: 171.220345,
    arm: 335,
    angles: [210.820379, 329.328325, 90],
    endstopZ: 332,
    printRadius: 133,
  },
  board: { machine: 'kiln-flsun-t1', image: '/fw/t1-flash.bin', config: '/config/t1-stage-b.cfg', kilnConfig: '/config/t1-kiln.cfg', hostname: 'FLSunT1Pro' },
  min: [-133, -133, -5],
  max: [133, 133, 332],
  limits: {
    maxVelocity: 1000,
    maxAccel: 30000,
    squareCornerVelocity: 5,
    maxZVelocity: 1000,
    maxZAccel: 30000,
  },
  homingSpeed: [40, 40, 40],
  endstop: [0, 0, 332],
  extruder: nozzle(320, { kp: 14.155, ki: 0.303, kd: 165.086 }),
  bed: {
    name: 'heater_bed',
    ambient: 25,
    heatRate: 0.9,
    lossRate: 0.006,
    maxTemp: 130,
    pid: { kp: 18.24, ki: 0.558, kd: 149.109 },
  },
  // the towers (the "ab" the CoreXY readout uses is unused on a delta)
  rotationDistance: { ab: 60, z: 60 },
  fullSteps: 200,
  microsteps: 32,
  speedCap: 0,
  screen: { w: 480, h: 272 }, // the T1's 4.3" panel
};

// The FLSun V400 (emulated only): FLSun's stock printer.cfg "Vol:1.4"
// (2023-06-21) and nominal calibration; its mainboard runs the T1's image
export const FLSUN_V400: PrinterProfile = {
  id: 'flsunv400',
  name: 'FLSun V400',
  kinematics: 'delta',
  delta: {
    radius: 161.75,
    arm: 345,
    angles: [210, 330, 90],
    endstopZ: 417,
    printRadius: 152,
  },
  board: { machine: 'kiln-flsun-v400', image: '/fw/t1-flash.bin', config: '/config/v400-stage-b.cfg', kilnConfig: '/config/v400-kiln.cfg', hostname: 'flsun-v400' },
  min: [-152, -152, -5],
  max: [152, 152, 417],
  limits: {
    maxVelocity: 600,
    maxAccel: 10000,
    squareCornerVelocity: 5,
    maxZVelocity: 600,
    maxZAccel: 10000,
  },
  homingSpeed: [40, 40, 40],
  endstop: [0, 0, 417],
  extruder: nozzle(315, { kp: 18.24, ki: 0.558, kd: 149.109 }),
  bed: {
    name: 'heater_bed',
    ambient: 25,
    heatRate: 0.7,
    lossRate: 0.005,
    maxTemp: 120,
    pid: { kp: 80.041, ki: 2.422, kd: 300.123 },
  },
  rotationDistance: { ab: 40, z: 40 },
  fullSteps: 200,
  microsteps: 16,
  speedCap: 0,
  screen: { w: 1024, h: 600 },
};

// The Sovol M1D: two heads on a gantry that flies over a fixed bed, the
// right one changing between six nozzles. Only on its own Klipper
// (?engine=klipper), whose files come from its owner's backup
// (py/m1d/stage_m1d.sh)
export const SOVOL_M1D: PrinterProfile = {
  id: 'm1d',
  name: 'Sovol M1D',
  kinematics: 'corexy',        // (its readout; Klipper's is cartesian, dual_carriage)
  min: [-13, -1, -5],
  max: [373, 305, 355],
  limits: {
    maxVelocity: 600,
    maxAccel: 10000,
    squareCornerVelocity: 5,
    maxZVelocity: 10,
    maxZAccel: 450,
  },
  homingSpeed: [60, 60, 5],
  endstop: [-8.9, 0, 0],
  extruder: nozzle(300, { kp: 22, ki: 1, kd: 110 }),
  bed: {
    name: 'heater_bed',
    ambient: 25,
    heatRate: 0.7,
    lossRate: 0.005,
    maxTemp: 110,
    pid: { kp: 70.9594, ki: 1.1064, kd: 1151.932 },
  },
  rotationDistance: { ab: 39, z: 4 },
  fullSteps: 200,
  microsteps: 16,
  speedCap: 0,
  screen: { w: 854, h: 480 },
  bedCenter: [170, 150],
};

// The emulated deltas, by ?printer=
export const FLSUN_DELTAS = [FLSUN_T1, FLSUN_V400];
// the printers the emulated page boots on boards of their own (profile.board)
export const BOARD_PROFILES: PrinterProfile[] = [...FLSUN_DELTAS, PROFILES.find((p) => p.id === 'ad5x')!,
  PROFILES.find((p) => p.id === 'u1')!];

/** Where a sample print goes: the bed's middle (a delta's is X0 Y0) */
export function bedCenter(p: PrinterProfile): [number, number] {
  if (p.bedCenter) return p.bedCenter;
  if (p.kinematics === 'delta') return [0, 0];
  return [(Math.max(0, p.min[0]) + p.max[0]) / 2, (Math.max(0, p.min[1]) + p.max[1]) / 2];
}
