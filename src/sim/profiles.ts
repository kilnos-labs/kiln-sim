// The simulated printers. Dimensions, motion limits and heater PIDs follow
// Kiln OS's configs (klipper/creator5/creator5.cfg, klipper/ad5x/ad5x.cfg); the thermal
// models are rough figures for a plausible heat-up, not measurements.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { HeaterModel } from './heater';
import type { Limits } from './planner';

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
  // staged it: py/kiln_flsun_config.py)
  kilnConfig?: string;
  // klippy's host name: the stock one, which HelixScreen knows the printer by
  hostname?: string;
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
  },
];

// The FLSun T1 (a delta), for the emulated firmware only (the simulated
// printer moves a CoreXY with a bed in Z): FLSun's stock printer.cfg and
// factory calibration, as the kiln-flsun-t1 machine builds it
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
  extruder: nozzle(320, { kp: 20, ki: 2, kd: 80 }),
  bed: {
    name: 'heater_bed',
    ambient: 25,
    heatRate: 0.9,
    lossRate: 0.006,
    maxTemp: 130,
    pid: { kp: 60, ki: 1, kd: 700 },
  },
  // the towers (the "ab" the CoreXY readout uses is unused on a delta)
  rotationDistance: { ab: 60, z: 60 },
  fullSteps: 200,
  microsteps: 32,
  speedCap: 0,
  screen: { w: 480, h: 272 }, // the T1's 4.3" panel
};

// The FLSun V400 (emulated only): the V400's mainboard runs the T1's image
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

// The emulated deltas, by ?printer=
export const FLSUN_DELTAS = [FLSUN_T1, FLSUN_V400];
