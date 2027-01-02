// SPDX-License-Identifier: GPL-3.0-or-later
// The Sovol M1D around its seven boards, all of them Klipper's MCU code
// (WasmBoard, on a CAN bus: canbus.js): the motors turn by the boards'
// step pins, and from where that puts the two heads come the switches, the
// bed under the eddy coil, the nozzle docks and the changer's lock, the
// feeder's filaments; the heaters, thermistors and fans besides. The
// lockstep host calls update() before it lets the boards run on. The pins
// are the ones in Sovol's stock configuration.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import { heat } from './heater.js';

const EV_GPIO_LEVEL = 1;
const TAU = Math.PI * 2;
const AMBIENT_C = 25;

/** 'PC15' as port * 16 + pin */
const P = (name) => (name.charCodeAt(1) - 65) * 16 + +name.slice(2);

// The boards, each with its id on the CAN bus: Sovol builds each board's
// into its firmware, so every M1D has these (its printer.cfg names them)
export const M1D_BOARDS = [
  { name: 'mcu', build: 'bridge', uuid: '21d37c023dda' },     // the USB-to-CAN bridge
  { name: 'main', build: 'f407', uuid: '0d1445047cdd' },      // the motion board
  { name: 't0', build: 'f103', uuid: 'f65978b910d2' },        // the fixed toolhead (T0)
  { name: 'flex', build: 'f103', uuid: '152c3e76629a' },      // the changer's (T1-T6)
  { name: 'nozzle', build: 'f103', uuid: '393a53a4cf57' },    // the six nozzles' heaters
  { name: 'feed', build: 'f103', uuid: 'ceb4643d46c8' },      // the filament feeder
  { name: 'chamber', build: 'f103', uuid: 'cf1a7b6fb14b' },   // the chamber heater
];
// The ones the printer runs without (their [mcu] is `optional`), and
// whether a new one has them
const OPTIONAL = { feed: true, chamber: false };

// Motors: mm a turn (200 full steps of 16 microsteps, a step on each edge
// of the step pin), `up`: the direction pin's level for a move Klipper
// counts up; the hard stops, where a motor stalls; where it stands at power
// on (the firmware can't know). The enable pins are all active low
const FREE = Infinity;
const motor = (step, dir, up, enable, turn, min, max, start) =>
  ({ step: P(step), dir: P(dir), up, enable: P(enable), mm: turn / 3200, min, max, start });
const MOTORS = {
  main: {
    x: motor('PE3', 'PE2', 0, 'PE5', 39, -13.5, 374.5, 60),
    x1: motor('PD3', 'PD2', 0, 'PD5', 39, -13.5, 374.5, 330),
    y: motor('PA6', 'PA7', 0, 'PA4', 39, -2, 361, 120),
    y1: motor('PC6', 'PD15', 1, 'PC8', 39, -2, 361, 120),
    z: motor('PB3', 'PD7', 1, 'PE1', 4, -6, 362, 20.3),
    z1: motor('PC11', 'PC10', 1, 'PD0', 4, -6, 362, 19.8),
    z2: motor('PA8', 'PC9', 1, 'PA10', 4, -6, 362, 20.1),
    z3: motor('PD9', 'PD8', 1, 'PD11', 4, -6, 362, 20),
  },
  t0: {
    e0: motor('PA8', 'PA9', 0, 'PA11', 9.64, -FREE, FREE, 0),
    lift: motor('PA15', 'PB3', 0, 'PB4', 0.914, -5.2, 0.5, -2),
  },
  flex: {
    e1: motor('PA8', 'PA9', 0, 'PA11', 9.64, -FREE, FREE, 0),
  },
  feed: {
    selector: motor('PA15', 'PB3', 0, 'PB4', 14.21, -1, 62, 12),
    feed: motor('PA8', 'PA9', 0, 'PA11', 8.799, -FREE, FREE, 0),
  },
};

// Thermistors: the printer's own tables ([temperature, ohms] x 3) and
// pull-ups, the curve through them as klippy's thermistor.py has it
function ntc(points, pullup) {
  const [[i1, l1], [i2, l2], [i3, l3]] = points.map(([t, r]) => [1 / (t + 273.15), Math.log(r)]);
  const c = (x) => x * x * x;
  const i12 = i1 - i2, i13 = i1 - i3, l12 = l1 - l2, l13 = l1 - l3;
  let c3 = (i12 - (i13 * l12) / l13) / (c(l1) - c(l2) - ((c(l1) - c(l3)) * l12) / l13);
  let c2 = (i12 - c3 * (c(l1) - c(l2))) / l12;
  if (c3 <= 0) { // no such curve: klippy takes a beta
    c3 = 0;
    c2 = i13 / l13;
  }
  const c1 = i1 - c2 * l1 - c3 * c(l1);
  /** The level the ADC sees at `temp` C, 0-65535 of the supply */
  return (temp) => {
    // by bisection on ln R (near the table: further out the bed's curve
    // turns back)
    const want = 1 / (temp + 273.15);
    let lo = l3 - 1.5, hi = l1 + 1;
    for (let i = 0; i < 30; i++) {
      const x = (lo + hi) / 2;
      if (c1 + c2 * x + c3 * c(x) < want) lo = x; else hi = x;
    }
    const r = Math.exp(lo);
    return (r / (r + pullup)) * 65535;
  };
}
const NTC_BED = ntc([[25, 100000], [50, 18085.4], [100, 4720.6]], 4700);
const NTC_T0 = ntc([[25, 110000], [100, 7008], [220, 435]], 11500);
const NTC_NOZZLE = ntc([[25, 100000], [100, 7008], [220, 435]], 11500);
const NTC_CHAMBER = ntc([[25, 103000], [50, 30000], [80, 20500]], 20000);
const NTC_OUTLET = ntc([[25, 100000], [150, 1641.9], [250, 226.15]], 20000);

// Heaters: W into the block (J/K), which warms the thermistor's side (J/K)
// through g and loses `loss` to the air (W/K); that side loses `wall`. The
// chamber's block is the heater in its duct, its other side the chamber's
// air: 60 C takes about ten minutes, a guess
const HOTEND = { watts: 60, block: 5.33, side: 2.43, g: 0.526, loss: 0.12 };
const HEATERS = {
  main: [{ name: 'bed', heater: P('PD12'), sensor: P('PC5'), ntc: NTC_BED, watts: 800, block: 1500, side: 60, g: 20, loss: 5 }],
  t0: [{ name: 'T0', heater: P('PB7'), sensor: P('PA5'), ntc: NTC_T0, ...HOTEND }],
  nozzle: [['PA9', 'PC5'], ['PA8', 'PC4'], ['PC9', 'PC3'], ['PC8', 'PC2'], ['PC7', 'PC1'], ['PC6', 'PC0']]
    .map(([h, s], i) => ({ name: `T${i + 1}`, heater: P(h), sensor: P(s), ntc: NTC_NOZZLE, ...HOTEND })),
  chamber: [{ name: 'chamber', heater: P('PA0'), sensor: P('PA5'), ntc: NTC_CHAMBER, watts: 400, block: 300, side: 5000, g: 6, loss: 0, wall: 4 }],
};
const EDDY_SENSOR = P('PA3');    // the coil's own thermistor (t0), in the air
const OUTLET_SENSOR = P('PA4');  // the chamber heater's duct
const HEAT_S = 0.05;             // how often the thermistors are set

// Fans: rpm at full speed, two pulses a turn on the tachometer; the rotor
// follows the drive with FAN_TAU's lag
const FANS = {
  t0: [['PA6', 'PA1', 9000], ['PA7', 'PA2', 8000]],
  flex: [['PA7', 'PA2', 8000]],
  nozzle: [['PD15', 'PD13', 9000], ['PD14', 'PD12', 9000], ['PB1', 'PE9', 9000], ['PB0', 'PA6', 9000],
    ['PA3', 'PA1', 9000], ['PA2', 'PA0', 9000], ['PA7', 'PE11', 5000], ['PE14', 'PE13', 5000]],
};
const FAN_TAU = 0.5;

// The eddy coil's frequency over the bed (mm between the nozzle and the
// bed, Hz): the curve a real M1D's factory calibration stored
const EDDY = [[0.05, 5875026.972], [0.25, 5863313.709], [0.45, 5852328.874], [0.65, 5842380.189],
  [0.85, 5833549.542], [1.05, 5825512.171], [1.25, 5818341.810], [1.45, 5811964.365], [1.65, 5806073.838],
  [1.85, 5800703.809], [2.05, 5795926.415], [2.25, 5791566.407], [2.45, 5787669.520], [2.65, 5784054.884],
  [2.85, 5780753.374], [3.05, 5777745.881], [3.25, 5775024.705], [3.45, 5772498.817], [3.65, 5770188.819],
  [3.85, 5768058.137], [4.05, 5766205.325]];
const EDDY_SLOPE0 = (EDDY[1][1] - EDDY[0][1]) / (EDDY[1][0] - EDDY[0][0]);
const LAST = EDDY[EDDY.length - 1], BEFORE = EDDY[EDDY.length - 3];
const EDDY_TAIL_MM = 2.4; // past the calibration: on towards a coil in free air
const EDDY_TAIL_HZ = ((BEFORE[1] - LAST[1]) / (LAST[0] - BEFORE[0])) * EDDY_TAIL_MM;

export function eddyHz(gap) {
  if (gap <= EDDY[0][0]) return EDDY[0][1] + (gap - EDDY[0][0]) * EDDY_SLOPE0;
  if (gap >= LAST[0]) return LAST[1] - EDDY_TAIL_HZ * (1 - Math.exp((LAST[0] - gap) / EDDY_TAIL_MM));
  const i = EDDY.findIndex(([mm]) => mm > gap);
  const [a, fa] = EDDY[i - 1], [b, fb] = EDDY[i];
  return fa + ((fb - fa) * (gap - a)) / (b - a);
}

// The nozzle docks (the changer's X; its Y when parked in one). At 353 the
// empty place where the lock is worked without a nozzle
const DOCK_X = [55.5, 97.5, 139.5, 181.5, 223.5, 265.5, 353];
const DOCK_Y = 357.25;
const DOCK_DEPTH = 3; // the nozzle leaves its dock (and the lock its key) here
const DOCK_PINS = ['PD2', 'PD1', 'PD0', 'PC12', 'PC11', 'PC10'];
// The lock: a key in the dock turns it as the extruder runs
const LOCK_TURN = 3;  // mm of extruder from stop to stop
const LOCK_AT = 2.2;

// The feeder: its channels' switches and motion sensors
const FEED_SWITCH = ['PB10', 'PB0', 'PA6', 'PA4', 'PA1', 'PC14'];
const FEED_MOTION = ['PB11', 'PB1', 'PA7', 'PA5', 'PA3', 'PC15'];
const CHANNEL_MM = 10;
const PULSE_MM = 4.5;
const FEED_GEAR = 30;   // from the switch to the feed gear
// from the switch to the toolhead's: what Sovol unloads by, less some
const TUBE_MM = [1250, 1150, 1100, 1050, 1000, 950];
const HEAD_GEAR = 25;   // from the toolhead's switch to its extruder gear
const HEAD_TIP = 80;    // ... and to the nozzle, where the filament melts away

const LIFT_WORK = -2.6; // T0's lift with its nozzle down to work
// The calibration switch past the bed, which a nozzle presses, and what
// each nozzle is off from T0, as a real M1D measured them (its [tool T1-6]
// gcode offsets: X and Y where the head has to go, Z how much lower to
// touch)
const SENSOR_AT = [295, 308.7], SENSOR_R = 4, SENSOR_H = 0.45;
export const NOZZLE_OFF = [[0, 0, 0], [-0.891, 0.224, -0.064], [-0.840, 0.448, -0.124], [-0.827, 0.240, -0.085],
  [-0.815, 0.360, -0.058], [-0.845, 0.258, -0.042], [-0.778, 0.130, -0.096]];

// The trail of where the motors were, for the page's 3D view
// (m1dfollow.ts): a sample every PATH_S of the printer's time while
// something moves
const PATH_S = 0.004, PATH_KEEP = 20000;
const BED_MID = [165, 150];

export class M1dWorld {
  /**
   * @param {object} o
   * @param {Record<string, import('./wasmboard.js').WasmBoard>} o.boards  by their names (M1D_BOARDS)
   * @param {import('./canbus.js').CanBus} [o.can]  the bus, for a cable pulled out
   * @param {object} [o.kept]  keep()'s, from before a power cut
   */
  constructor({ boards, can, kept }) {
    this.b = boards;
    this.can = can;
    this.log = [];
    this.plugged = { ...OPTIONAL };
    this.levels = new Map();
    /** each motor's place, mm @type {Record<string, number>} */
    this.pos = {};
    this.motors = {};
    this.pins = {};
    this.heaters = {};
    this.fans = [];
    this.resets = {};
    this.air = AMBIENT_C;
    this.heatAt = -1;
    for (const name of Object.keys(boards)) {
      const at = (this.pins[name] = new Map());
      this.resets[name] = boards[name].resets;
      for (const [n, o] of Object.entries(MOTORS[name] ?? {})) {
        const m = (this.motors[n] = { ...o, n, board: name });
        this.pos[n] = m.start;
        m.steps = Math.round(m.start / m.mm);
        at.set(m.step, (v) => this._edge(m, v));
        at.set(m.dir, (v) => { m.sign = v === m.up ? 1 : -1; });
        at.set(m.enable, (v) => { m.on = !v; });
      }
      for (const o of HEATERS[name] ?? []) {
        const h = (this.heaters[o.name] = { ...o, board: name, on: 0, t: 0, core: AMBIENT_C, temp: AMBIENT_C });
        at.set(h.heater, (v, t) => { this._heat(h, t); h.on = v; });
      }
      for (const [pwm, tach, rpm] of FANS[name] ?? []) {
        const f = { board: name, tach: P(tach), full: rpm, rpm: 0, on: 0, since: 0, lit: 0, told: 0 };
        this.fans.push(f);
        at.set(P(pwm), (v, t) => { if (f.on) f.lit += t - f.since; f.on = v; f.since = t; });
      }
      this._released(name);
    }
    // the docks and the changer: the nozzles in their docks (T1-T6), the one
    // on the head (0-5), the dock the head is in (6: the free place), the lock
    this.docked = Array(6).fill(true);
    this.head = null;
    this.at = null;
    this.turn = 0;
    // filament: how far each is in (mm from the switch), null: out
    this.lanes = Array(6).fill(FEED_GEAR + 1);
    this.spool0 = true;
    this.wheel = Array(6).fill(0);
    this.trail = [];
    this.trailN = 0;     // samples so far
    this.trailT = -1;
    this.trailDue = true;
    this.dirty = true;
    this.moved = { e1: 0, feed: 0 };
    this.anyMoved = false;
    if (kept) {
      for (const k of ['docked', 'head', 'turn', 'lanes', 'spool0', 'plugged']) this[k] = kept[k];
      for (const m of Object.values(this.motors)) {
        this.pos[m.n] = kept.pos[m.n];
        m.steps = Math.round(this.pos[m.n] / m.mm);
      }
    }
    boards.t0.addAccelerometer();
    boards.flex.addAccelerometer();
    this._plugs();
    this.update();
  }

  /** What a power cut leaves as it is: for the next M1dWorld's `kept` */
  keep() {
    const { docked, head, turn, lanes, spool0, plugged, pos } = this;
    return structuredClone({ docked, head, turn, lanes, spool0, plugged, pos });
  }

  /** The page's card: {lane: 0 (T0's spool) or 1-6, in}: filament put in or
   *  pulled out; {dock: 1-6, in}: a nozzle put in or taken out;
   *  {board: 'chamber' or 'feed', in}: its cable */
  set(msg) {
    const on = msg.in !== false;
    if (msg.board in this.plugged) {
      this.plugged[msg.board] = on;
      this._plugs();
    }
    if (msg.lane === 0) this.spool0 = on;
    else if (msg.lane >= 1 && msg.lane <= 6) this.lanes[msg.lane - 1] = on ? FEED_GEAR + 1 : null;
    if (msg.dock >= 1 && msg.dock <= 6) this.docked[msg.dock - 1] = on;
    this.dirty = true;
  }

  state() {
    return {
      head: this.head === null ? null : this.head + 1, docked: [...this.docked], locked: this.turn >= LOCK_AT,
      lanes: [...this.lanes], spool0: this.spool0, boards: { ...this.plugged }, air: this.air,
    };
  }

  /** The trail's samples since the last take ([time, x, x1, y, z, lift, e0, e1]: s, mm), as m1dfollow.ts has them */
  takeTrail() {
    return { n: this.trailN, time: this._now(), path: this.trail.splice(0), state: this.state() };
  }

  temps() {
    return Object.fromEntries(Object.entries(this.heaters).map(([n, h]) => [n, h.temp]));
  }

  _now() { return this.b.main.parkTime() / 1e9; }

  // the boards ----------------------------------------------------------

  // A board's pins let go (power on, reset): motors free, heaters off
  _released(name) {
    for (const m of Object.values(this.motors)) {
      if (m.board === name) Object.assign(m, { level: 0, on: false, sign: m.up ? -1 : 1 });
    }
    const t = this.b[name].parkTime() / 1e9;
    for (const h of Object.values(this.heaters)) if (h.board === name) { this._heat(h, t); h.on = 0; }
    for (const f of this.fans) if (f.board === name && f.on) { f.lit += t - f.since; f.on = 0; }
  }

  _level(board, name, on) {
    const key = `${board}${name}`;
    if (this.levels.get(key) === on) return;
    this.levels.set(key, on);
    const p = P(name);
    this.b[board].setInput(p >> 4, p & 15, on);
  }

  _plugs() {
    // a cable pulled takes the board's supply and its wires
    for (const [name, on] of Object.entries(this.plugged)) {
      if (!this.can || on === !this.can.off.has(name)) continue;
      if (on) this.can.off.delete(name);
      else this.can.off.add(name);
      this.b[name].reset();
    }
  }

  _edge(m, level) {
    if (level === m.level) return;
    m.level = level;
    if (!m.on) return;
    const at = (m.steps + m.sign) * m.mm;
    if (at < m.min || at > m.max) return; // against its stop
    m.steps += m.sign;
    this.pos[m.n] = at;
    if (m.n in this.moved) this.moved[m.n] += m.sign * m.mm;
    this.anyMoved = true;
  }

  _heat(h, to) {
    // (what stands in the chamber is in its air)
    heat(h, to, h.name === 'chamber' ? AMBIENT_C : this.air);
  }

  _thermistor(board, p, curve, temp) {
    const key = `${board}~${p}`, was = this.levels.get(key);
    if (was !== undefined && Math.abs(was - temp) < 0.01) return;
    this.levels.set(key, temp);
    this.b[board].setAnalog(p >> 4, p & 15, curve(temp));
  }

  // the heaters, thermistors and fans, every HEAT_S
  _slow(now) {
    const dt = now - this.heatAt;
    if (dt < HEAT_S && this.heatAt >= 0) return;
    this.heatAt = now;
    for (const h of Object.values(this.heaters)) {
      this._heat(h, now);
      this._thermistor(h.board, h.sensor, h.ntc, h.temp);
    }
    const { chamber } = this.heaters;
    this.air = chamber.temp;
    this._thermistor('chamber', OUTLET_SENSOR, NTC_OUTLET, chamber.core);
    this._thermistor('t0', EDDY_SENSOR, NTC_T0, this.air);
    for (const f of this.fans) {
      const lit = f.lit + (f.on ? now - f.since : 0);
      f.lit = 0;
      f.since = now;
      const want = Math.min(1, lit / Math.max(dt, 1e-6)) * f.full;
      f.rpm = want + (f.rpm - want) * Math.exp(-dt / FAN_TAU);
      if (f.rpm < 100 && !want) f.rpm = 0;
      if (Math.abs(f.rpm - f.told) < 20 && (f.rpm || !f.told)) continue;
      f.told = f.rpm;
      this.b[f.board].setTacho(f.tach >> 4, f.tach & 15, (f.rpm / 60) * 2);
    }
  }

  /** Bring the boards' inputs up to where everything is */
  update() {
    for (const [name, board] of Object.entries(this.b)) {
      if (board.resets !== this.resets[name]) {
        this.resets[name] = board.resets;
        this._released(name);
        this.dirty = true;
      }
      const at = this.pins[name];
      for (const [t, type, port, p, value] of board.readEvents()) {
        if (type === EV_GPIO_LEVEL) at.get(port * 16 + p)?.(value, t);
      }
    }
    const now = this._now();
    this._slow(now);
    this._record(now);
    if (!this.anyMoved && !this.dirty) return;
    this.anyMoved = this.dirty = false;
    const { e1, feed } = this.moved, p = this.pos;
    this.moved = { e1: 0, feed: 0 };
    this._level('t0', 'PC15', p.x <= -8.9);
    this._level('flex', 'PB1', p.x1 >= 368.4);
    this._level('mcu', 'PA4', p.y <= 0);
    this._level('t0', 'PA10', p.lift >= 0);
    this._level('feed', 'PB12', p.selector <= 0);
    this._eddy();
    this._sensor();
    this._changer(e1);
    this._filament(e1, feed);
  }

  _record(now) {
    this.trailDue ||= this.anyMoved;
    if (!this.trailDue || now - this.trailT < PATH_S) return;
    this.trailDue = false;
    this.trailT = now;
    const p = this.pos;
    this.trail.push([now, p.x, p.x1, p.y, this._z(...BED_MID), p.lift, p.e0, p.e1]);
    this.trailN++;
    if (this.trail.length > PATH_KEEP) this.trail.splice(0, this.trail.length - PATH_KEEP);
  }

  // the printer -----------------------------------------------------------

  // the gantry's height at x, y, on its four motors ([quad_gantry_level]
  // gantry_corners: z front left, z1 back left, z2 back right, z3 front right)
  _z(x, y) {
    const p = this.pos, u = (x + 60) / 470, v = (y + 10) / 430;
    const left = p.z + (p.z1 - p.z) * v, right = p.z3 + (p.z2 - p.z3) * v;
    return left + (right - left) * u;
  }

  /** From T0's nozzle down to the bed, mm */
  gap() {
    const p = this.pos;
    return this._z(p.x, p.y) + p.lift - LIFT_WORK;
  }

  _eddy() {
    // the coil rides on the T0 nozzle's lift: once the nozzle is on the
    // plate, it comes no closer
    const hz = eddyHz(Math.max(0, this.gap()));
    if (this.hz !== undefined && Math.abs(hz - this.hz) < 0.5) return;
    this.hz = hz;
    this.b.t0.setCoil(hz);
  }

  _sensor() {
    const p = this.pos;
    const presses = (tool, x, h) => {
      const [ox, oy, oz] = NOZZLE_OFF[tool];
      return Math.hypot(x - ox - SENSOR_AT[0], p.y - oy - SENSOR_AT[1]) < SENSOR_R && this._z(x, p.y) + h - oz <= SENSOR_H;
    };
    this._level('main', 'PE9', presses(0, p.x, p.lift - LIFT_WORK) || (this.head !== null && presses(this.head + 1, p.x1, 0)));
  }

  _changer(e) {
    const { x1: x, y } = this.pos;
    let at = null;
    if (y >= DOCK_Y - DOCK_DEPTH) {
      const i = DOCK_X.findIndex((dx) => Math.abs(x - dx) < 2);
      if (i >= 0) at = i;
    }
    if (at !== null) {
      this.turn = Math.min(LOCK_TURN, Math.max(0, this.turn + e));
      if (this.at === null && at < 6 && this.head !== null) {
        // the head brings its nozzle: into the dock
        if (this.docked[at]) this.log.push(`T${this.head + 1} brought to dock ${at + 1}, which has its nozzle`);
        else {
          this.docked[at] = true;
          this.head = null;
        }
      }
    } else if (this.at !== null && this.at < 6 && this.turn >= LOCK_AT && this.docked[this.at]) {
      // out of the dock: a locked head takes the nozzle along
      this.docked[this.at] = false;
      this.head = this.at;
      this.log.push(`nozzle T${this.at + 1} on the head`);
    }
    this.at = at;
    this._level('flex', 'PC14', this.turn >= LOCK_AT);
    DOCK_PINS.forEach((name, i) => this._level('nozzle', name, this.docked[i]));
  }

  _filament(e, feed) {
    let channel = Math.round(this.pos.selector / CHANNEL_MM);
    if (Math.abs(this.pos.selector - channel * CHANNEL_MM) > 2) channel = null;
    let atHead = false;
    this.lanes.forEach((tip, i) => {
      if (tip !== null && (feed || e)) {
        let d = i === channel && tip >= FEED_GEAR ? feed : 0;
        // the toolhead's extruder holds it: the feed gear slips
        if (tip >= TUBE_MM[i] + HEAD_GEAR && i === this.head) d = e;
        if (d) {
          this.lanes[i] = tip = Math.min(TUBE_MM[i] + HEAD_TIP, Math.max(FEED_GEAR - 0.1, tip + d));
          this.wheel[i] += d;
        }
      }
      // each nozzle keeps its own filament in the dock: the head's sensor
      // sees the one of the nozzle it carries
      atHead ||= i === this.head && tip !== null && tip >= TUBE_MM[i];
      this._level('feed', FEED_SWITCH[i], tip !== null);
      this._level('feed', FEED_MOTION[i], (((this.wheel[i] % PULSE_MM) + PULSE_MM) % PULSE_MM) >= PULSE_MM / 2);
    });
    this._level('flex', 'PA4', atHead);
    this._level('main', 'PD1', this.spool0);
  }

  /** The motors' angles (rad): the left head's X, Y, Z */
  angles() {
    const { x, y, z } = this.pos;
    return [(x / 39) * TAU, (y / 39) * TAU, (z / 4) * TAU];
  }
}
