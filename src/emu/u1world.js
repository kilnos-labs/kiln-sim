// The Snapmaker U1 around its five boards (the main board, four
// toolheads): the docks and the head on the carriage, the coil in each
// head over the bed, the feeders and their filaments, the heaters, the top
// cover and its fans, and the SoC's supply lines. One world for both kinds
// of boards: Klipper's MCU code in WebAssembly (WasmBoard) and the
// firmware on QEMU (u1qemu.js). The lockstep host calls update() before it
// lets the boards run on.
//
// The boards have their motors, the stepper drivers and the walls these
// stall at (qemu/hw/arm/kiln_u1_motion.h); here is where that puts
// everything, and what the boards' inputs then are.
//
// The pins are the ones in Snapmaker's published configuration
// (u1-klipper, lava/printer.cfg).
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import { heat } from './heater.js';

const EV_GPIO_LEVEL = 1, EV_GPIO_MODE = 2, EV_RESET = 4, EV_PWM = 10;
const PWM_MAX = 255;
const AMBIENT_C = 25;
const TAU = Math.PI * 2;

/** 'PC15' as port * 16 + pin */
const P = (name) => (name.charCodeAt(1) - 65) * 16 + +name.slice(2);

// Analog levels (0-65535 of the supply). A hall at its magnet reads 0 ohm;
// nothing there, a 100k NTC at 25 C with a 4.7k pull-up
const PRESSED = 0, IDLE = 62576;
const ADC_PORTS = 3; // A to C have the chips' analog inputs

/** What the ADC sees of an NTC 100k beta 3950 to ground, 4.7k up, at `c` C */
function ntc(c) {
  const r = 100000 * Math.exp(3950 * (1 / (c + 273.15) - 1 / 298.15));
  return (r / (r + 4700)) * 65535;
}

// The heaters. The figures are the FLSun T1's, but the hotend's power and
// loss: Snapmaker's config holds a docked head at half power
// (idle_hold_max_power: 0.5) and heats it to print temperature there, so
// half power must hold well above 205 C (70 W, 0.16 W/K: about 244 C; the
// T1's 60 W, 0.189 W/K stopped near 190 C and klippy's verify_heater shut
// the printer down)
const BED = { heater: P('PE9'), sensor: P('PC2'), watts: 300, block: 600, side: 60, g: 20, loss: 2.4 };
const HOTEND = { heater: P('PB5'), sensor: P('PA2'), watts: 70, block: 5.33, side: 2.43, g: 0.526, loss: 0.16 };
const CAVITY = P('PC0');   // the room over the bed: a tenth of the way to the bed's block
const HEAT_S = 0.05;       // how often the thermistors are set

// The docks (xy_park_position, y 332.2): each head sits in its own at the
// back or rides the carriage. Snapmaker's pick: into the dock's row at the
// head's x, then horizontal_move_x (10 mm) toward extruder_grab_dir latches
// the head to the carriage, 1.5 mm back, out of the row. Its park: in
// latched, back to the dock's x (unlatched), out. So in the row, the
// carriage's offset from the dock toward the grab side says latched (past
// half the move) or not, and leaving the row takes the head along only when
// latched. `park`: the dock's hall on the main board
const DOCKS = [
  { x: 35.0, grab: 1, park: P('PB0') },
  { x: 102.7, grab: -1, park: P('PC4') },
  { x: 170.2, grab: -1, park: P('PC5') },
  { x: 237.7, grab: -1, park: P('PB1') },
];
const DOCK_Y = 332.2, DOCK_ROW = 2, DOCK_REACH = 13, GRAB_MOVE = 10;
// and on the head: latched to the carriage, riding it out of the dock
const ACTIVE = P('PB1'), GRAB_VALID = P('PA3');

// The bed's surface, where Z 0 is the build plate's top: the plate (a
// spring steel sheet) lies on the heated bed, which has a round hole near
// its back left corner for the tools' XYZ offset calibration
// (lava/xyz_offset_calibration.cfg: XYZ_OFFSET_CALIBRATE probes the hole's
// floor at (13, 233.5), then its wall in +-Y from 6 mm out and fits a
// circle; _DETECT_PLATE takes the plate for gone when the hole reads more
// than 1.1 mm under the bed next to it). The plate's thickness and the
// hole's size are guesses that fit those macros, not measured
const PLATE_T = 1, HOLE = [13, 234.5], HOLE_R = 7.5, HOLE_D = 2;
// The coil in each head (Snapmaker's eddy-current Z probe): its frequency
// rises as the bed nears, so Klipper's 300 Hz trigger falls about 0.4 mm
// over the bed
const COIL_HZ = 1450000, COIL_RISE = 20000, COIL_DECAY = 0.1;
const coilHz = (gap) => COIL_HZ + COIL_RISE * Math.exp(-Math.max(gap, 0) / COIL_DECAY);

// The feeders, left and right, each with two lanes. One DC motor per
// feeder drives a swing gear: turning one way (PWM on its A pin) it feeds
// lane 1, the other way (B pin) lane 2. A hall tachometer counts the
// motor's turns (one pulse a turn); two wheels on each lane count the
// filament going by (6 pulses a turn of 31.4 mm); an analog port sensor
// sees the filament in the lane's inlet, and reads high when the module is
// not there at all
const FEEDERS = [
  { a: P('PD7'), b: P('PD6'), tach: P('PD15') },  // left
  { a: P('PD5'), b: P('PD4'), tach: P('PD14') },  // right
];
// Lanes are numbered by extruder: e0 is the left feeder's lane 2
const LANES = [
  { port: P('PA2'), wheels: [P('PD1'), P('PD0')], feeder: 0, dir: -1 },
  { port: P('PA3'), wheels: [P('PE5'), P('PE6')], feeder: 0, dir: 1 },
  { port: P('PA1'), wheels: [P('PD12'), P('PD13')], feeder: 1, dir: 1 },
  { port: P('PA0'), wheels: [P('PD9'), P('PD8')], feeder: 1, dir: -1 },
];
const FEED_RPM = 5000, FEED_TAU = 0.03, FEED_RATIO = 33; // motor turns per wheel turn
const WHEEL_MM = 31.4159, WHEEL_EDGES = 12;
const PORT_FILAMENT = 205 << 4, PORT_EMPTY = 2048 << 4;
// A lane's filament is its tip, in mm from the port: the head's filament
// switch, the extruder's gears, the nozzle. The feeder pushes the tip up to
// the gears; past them only the head's extruder moves it, and what goes
// past the nozzle melts (the tip stays there, the wheels turn). Once its
// spool has run out it has a tail too: the end goes past the port, the
// switch and the gears, and when it goes past the nozzle the lane is empty
const AT_SWITCH = 1000, AT_GEARS = 1002, AT_NOZZLE = 1060;
// the head's switch ("filament_motion_sensor", read as an analog button)
const FILAMENT_SWITCH = P('PA1');

// The top cover ("purifier"): the main board senses it, and runs its
// exhaust and inner fans (the inner one behind the G3, activated carbon and
// H12 HEPA filter) through a supply of their own; hardware PWM, inverted
const HAT = P('PA7'), HAT_LEVEL = 1490 << 4, HAT_POWER = P('PE15');
const HAT_FANS = [
  { pwm: P('PA8'), rpm: 4200 },
  { pwm: P('PA9'), rpm: 3600, tach: P('PA6') }, // 2 pulses a turn
];
const FAN_TAU = 0.6;

// The trail of where the head was, for the page's 3D view and its motor
// model: a sample every PATH_S of the printer's time while it moves
const PATH_S = 0.004, PATH_KEEP = 20000, RECENT_S = 10;

/** A first-order lag from `v` to `target` over `dt`: where it is then, and its integral */
function lag(v, target, dt, tau) {
  const k = Math.exp(-dt / tau);
  return [target + (v - target) * k, target * dt + (v - target) * tau * (1 - k)];
}

export class U1World {
  /**
   * @param {object} o
   * @param {import('./wasmboard.js').WasmBoard | import('./u1qemu.js').U1QemuBoard} o.main  the main board
   * @param {(import('./wasmboard.js').WasmBoard | import('./u1qemu.js').U1QemuBoard)[]} o.heads  the toolhead boards, T0 first
   * @param {object} [o.kept]  keep()'s, from before a power cut (WebAssembly boards)
   */
  constructor({ main, heads, kept }) {
    this.main = main;
    this.heads = heads;
    this.all = [main, ...heads];
    this.log = [];
    this.lines = { MAIN_MCU_POWER: true, HEAD_MCU_POWER: true }; // lava_io's: the supplies on from the plug
    this.levels = new Map(); // what each input was last set to
    this.out = new Map(this.all.map((b) => [b, new Map()])); // the outputs the world looks at
    this.at = -1;            // the feeders' and fans' time
    this.heatAt = -1;
    this.hat = false;
    this.plate = true;
    this.fans = [0, 0];      // the top cover's fans (rpm): exhaust, inner
    this.turns = [0, 0];
    this.feeders = FEEDERS.map((f) => ({ ...f, rpm: 0, turns: 0 }));
    this.heaters = this.all.map((board, i) => ({ board, ...(i ? HOTEND : BED), on: 0, t: 0, core: AMBIENT_C, temp: AMBIENT_C }));
    // power on: every head in its dock, every lane loaded to the nozzle
    this.docks = DOCKS.map((d) => ({ ...d, latched: false, carried: false }));
    /** @type {{ tip: number | null, tail: number | null, wheel: number }[]} */
    this.strands = LANES.map(() => ({ tip: AT_NOZZLE, tail: null, wheel: 0 }));
    this.active = DOCKS.map(() => false);
    this.lanes = DOCKS.map(() => false); // filament at each head's switch
    if (kept) {
      main.setAxes(kept.axes);
      kept.docks.forEach((d, i) => Object.assign(this.docks[i], d));
      this.strands = structuredClone(kept.strands);
      this.hat = kept.hat;
      this.plate = kept.plate;
    }
    this.axes = main.axes(3);
    main.setAxes(this.axes);
    for (const h of heads) h.setAxes(h.axes(1)); // (theirs from here, over their resets)
    this.filament = heads.map((h) => h.axes(1)[0]);
    this.trail = [];
    this.recent = [];
    this.trailT = -1;
    for (const b of this.all) for (let p = 0; p < ADC_PORTS * 16; p++) this._analog(b, p, IDLE);
    this.log.length = 0;
    this.update();
  }

  /** What a power cut leaves as it is: for the next U1World's `kept` */
  keep() {
    return structuredClone({
      axes: this.axes, docks: this.docks.map(({ latched, carried }) => ({ latched, carried })),
      strands: this.strands, hat: this.hat, plate: this.plate,
    });
  }

  /** The head on the carriage, -1 none */
  heldTool() { return this.active.indexOf(true); }
  /** The head's x and y and the bed's distance, mm */
  position() {
    const [a, b, z] = this.axes;
    return [(a + b) / 2, (a - b) / 2, z];
  }
  /** The motors' angles (rad): A, B, Z (through 3:1) */
  angles() {
    const [a, b, z] = this.axes;
    return [(a / 40) * TAU, (b / 40) * TAU, (z / 8) * 3 * TAU];
  }
  /** Where the head was since the last call: [t, x, y, z, filament the heads pushed (mm), the one on the carriage] */
  takePath() { return this.trail.splice(0); }
  /** ... and over the last seconds: [t, x, y] */
  recentMotion(seconds) {
    const from = this.main.parkTime() / 1e9 - seconds;
    return this.recent.filter((s) => s[0] >= from).map(([t, x, y]) => [t, x, y]);
  }
  /** What every thermistor is at, C: the bed, then the hotends */
  temps() { return this.heaters.map((h) => h.temp); }

  // what somebody does by hand ------------------------------------------

  /** A lane's filament: 'out' none, 'in' put in at the feeder's port,
   *  'loaded' to the nozzle, 'end' the spool run out (its end at the port) */
  setLane(lane, state) {
    const s = this.strands[lane];
    this._feed(this.main.parkTime() / 1e9); // the feeders up to now on it as it was
    if (state === 'end') {
      if (s.tip !== null) s.tail ??= 0;
    } else {
      s.tip = { out: null, in: 0, loaded: AT_NOZZLE }[state];
      s.tail = null;
    }
    this._lane(lane);
  }

  /** The top cover on the printer or not: its fans run only with it */
  setHat(on) {
    this.hat = !!on;
    this._analog(this.main, HAT, on ? HAT_LEVEL : IDLE);
  }

  /** The build plate on the bed or taken off: the coils probe the plate, or
   *  the bare bed and its calibration hole */
  setPlate(on) {
    this.plate = !!on;
    this._move();
  }

  /** One of these by the page's Peripherals card: {hat}, {plate}, {lane, state} */
  set(change) {
    if ('hat' in change) this.setHat(change.hat);
    if ('plate' in change) this.setPlate(change.plate);
    if ('lane' in change) this.setLane(change.lane, change.state);
  }

  /** lava_io, the SoC's GPIO tool, as Snapmaker's klippy runs it (at every
   *  start: MAIN_MCU_POWER 0 then 1, HEAD_MCU_POWER 0 then 1 with the heads'
   *  BOOT lines set; HEAD_MCU_POWER 0 on a heater or MCU fault). The supplies
   *  switch the boards off and on; the BOOT lines are kept, not modeled */
  lavaIo(name, value) {
    const on = Number(value) !== 0;
    if (this.lines[name] === on) return;
    this.lines[name] = on;
    if (name === 'MAIN_MCU_POWER') this.main.power(on);
    else if (name === 'HEAD_MCU_POWER') for (const h of this.heads) h.power(on);
    this.log.push(`lava_io ${name}=${on ? 1 : 0}`);
  }

  // the boards ----------------------------------------------------------

  _analog(board, pin, level) {
    const key = this.all.indexOf(board) * 1024 + pin;
    if (this.levels.get(key) === level) return;
    this.levels.set(key, level);
    board.setAnalog(pin >> 4, pin & 15, level);
  }

  _input(board, pin, on) {
    const key = this.all.indexOf(board) * 1024 + 512 + pin;
    if (this.levels.get(key) === !!on) return;
    this.levels.set(key, !!on);
    board.setInput(pin >> 4, pin & 15, on);
  }

  /** An output pin of a board changed at `t` */
  _output(i, t, pin, value) {
    const board = this.all[i], h = this.heaters[i];
    if (pin === h.heater) {
      heat(h, t, AMBIENT_C);
      h.on = value;
    } else if (!i) {
      this._feed(t);
      this.out.get(board).set(pin, value);
    }
  }

  /** Before each run of the boards: what they did since the last, through */
  update() {
    this.all.forEach((board, i) => {
      for (const [t, type, port, p, value] of board.readEvents()) {
        if (type === EV_GPIO_LEVEL || type === EV_PWM) this._output(i, t, port * 16 + p, value);
        else if (type === EV_GPIO_MODE && value === 0) this._output(i, t, port * 16 + p, 0); // an input again
        else if (type === EV_RESET) { // its pins let go
          for (const pin of [this.heaters[i].heater, ...this.out.get(board).keys()]) this._output(i, t, pin, 0);
        }
      }
    });
    const now = this.main.parkTime() / 1e9;
    this._feed(now);
    this._heat(now);
    // each head's extruder, on the filament in its gears
    this.heads.forEach((h, i) => {
      const mm = h.axes(1)[0], d = mm - this.filament[i];
      this.filament[i] = mm;
      if (d && this._there(this.strands[i], AT_GEARS - 0.01)) this._strand(i, d);
    });
    const axes = this.main.axes(3);
    if (axes.some((v, i) => v !== this.axes[i]) || this.trailT < 0) {
      this.axes = axes;
      this._move();
      this._record(now);
    }
  }

  _record(now) {
    if (now - this.trailT < PATH_S) return;
    this.trailT = now;
    const s = [now, ...this.position(), this.filament.reduce((a, b) => a + b, 0), this.heldTool()];
    this.trail.push(s);
    this.recent.push(s);
    if (this.trail.length > PATH_KEEP) this.trail.splice(0, this.trail.length - PATH_KEEP);
    if (this.recent.length > (2 * RECENT_S) / PATH_S) this.recent.splice(0, this.recent.length - RECENT_S / PATH_S);
  }

  _heat(now) {
    if (now - this.heatAt < HEAT_S && this.heatAt >= 0) return;
    this.heatAt = now;
    for (const h of this.heaters) {
      heat(h, now, AMBIENT_C);
      this._analog(h.board, h.sensor, Math.round(ntc(h.temp)));
    }
    this._analog(this.main, CAVITY, Math.round(ntc(AMBIENT_C + (this.heaters[0].core - AMBIENT_C) * 0.1)));
  }

  // the docks and the bed ------------------------------------------------

  /** How far the nozzle at x, y, z is from the nearest metal under it (mm):
   *  the plate's top, or with the plate off the bed's, the hole's floor,
   *  its wall or its rim */
  _gap(x, y, z) {
    if (this.plate) return z;
    const r = Math.hypot(x - HOLE[0], y - HOLE[1]), top = z + PLATE_T;
    if (r >= HOLE_R) return top;
    const side = HOLE_R - r;
    return Math.min(top + HOLE_D, top > 0 ? Math.hypot(side, top) : side);
  }

  _move() {
    const [x, y, z] = this.position();
    // where the bed meets the nozzle: its motor stalls there
    const over = Math.hypot(x - HOLE[0], y - HOLE[1]) < HOLE_R;
    const top = this.plate ? 0 : over ? -PLATE_T - HOLE_D : -PLATE_T;
    if (top !== this.top) this.main.setBedTop((this.top = top));
    const riding = this.docks.findLastIndex((d) => d.carried);
    this.docks.forEach((d, i) => {
      const row = y >= DOCK_Y - DOCK_ROW && Math.abs(x - d.x) <= DOCK_REACH;
      if (row && (riding < 0 || riding === i)) {
        d.latched = (x - d.x) * d.grab >= GRAB_MOVE / 2;
      } else if (!row && d.latched !== d.carried) {
        d.carried = d.latched; // out of the row: with the carriage or not
      }
      const out = d.carried && !row, active = d.latched || d.carried, head = this.heads[i];
      this._analog(this.main, d.park, out ? IDLE : PRESSED);
      this._analog(head, ACTIVE, active ? PRESSED : IDLE);
      this._analog(head, GRAB_VALID, out ? PRESSED : IDLE);
      if (active !== this.active[i]) {
        this.active[i] = active;
        this.log.push(`head ${i} ${active ? 'on the carriage' : 'off the carriage'}`);
      }
      const hz = out ? coilHz(this._gap(x, y, z)) : COIL_HZ; // (a parked head sees no bed)
      if (d.hz === undefined || Math.abs(hz - d.hz) >= 0.5) head.setCoil((d.hz = hz));
    });
  }

  // the feeders, the filaments, the cover's fans -------------------------

  /** Is filament at `where` on its way? */
  _there(s, where) { return s.tip !== null && s.tip >= where && (s.tail === null || s.tail < where); }

  _lane(i) {
    const s = this.strands[i], at = this._there(s, AT_SWITCH);
    this._analog(this.main, LANES[i].port, this._there(s, 0) ? PORT_FILAMENT : PORT_EMPTY);
    this._analog(this.heads[i], FILAMENT_SWITCH, at ? PRESSED : IDLE);
    if (at !== this.lanes[i]) this.log.push(`lane ${i} ${at ? 'at' : 'clear of'} the switch`);
    this.lanes[i] = at;
  }

  _strand(i, mm) {
    const s = this.strands[i];
    s.tip = Math.min(s.tip + mm, AT_NOZZLE); // past the nozzle it melts
    if (s.tail !== null && (s.tail += mm) >= AT_NOZZLE) { // all of it gone
      s.tip = s.tail = null;
      this.log.push(`lane ${i} ran out`);
    }
    if (this._there(s, 0)) s.wheel += Math.abs(mm); // the wheels sit just past the port
    const edges = (s.wheel * WHEEL_EDGES) / WHEEL_MM;
    LANES[i].wheels.forEach((pin, k) => this._input(this.main, pin, Math.floor(edges + k / 2) % 2));
    this._lane(i);
  }

  /** The feeders' motors and the cover's fans up to `now`, as they were switched until then */
  _feed(now) {
    const dt = now - this.at;
    if (dt <= 0) return;
    const first = this.at < 0;
    this.at = now;
    if (first) {
      this.setHat(this.hat);
      LANES.forEach((_, i) => this._lane(i));
      return;
    }
    const out = this.out.get(this.main);
    this.feeders.forEach((m, f) => {
      const a = out.get(m.a), b = out.get(m.b);
      const target = a && !b ? FEED_RPM : b && !a ? -FEED_RPM : 0;
      if (!target && Math.abs(m.rpm) < 1) { m.rpm = 0; return; }
      const [rpm, moved] = lag(m.rpm, target, dt, FEED_TAU), turns = moved / 60;
      m.rpm = rpm;
      m.turns += Math.abs(turns);
      this._input(this.main, m.tach, Math.floor(m.turns * 2) % 2);
      LANES.forEach((l, i) => {
        const s = this.strands[i];
        if (l.feeder !== f || l.dir !== Math.sign(turns) || !this._there(s, 0) || s.tip >= AT_GEARS) return;
        this._strand(i, Math.min((Math.abs(turns) / FEED_RATIO) * WHEEL_MM, AT_GEARS - s.tip));
      });
    });
    HAT_FANS.forEach((f, i) => {
      const pwm = this.hat && out.get(HAT_POWER) ? out.get(f.pwm) ?? PWM_MAX : PWM_MAX;
      const target = (1 - pwm / PWM_MAX) * f.rpm;
      if (!target && this.fans[i] < 1) { this.fans[i] = 0; return; }
      const [rpm, moved] = lag(this.fans[i], target, dt, FAN_TAU);
      this.fans[i] = rpm;
      this.turns[i] += moved / 60;
      if (f.tach !== undefined) this._input(this.main, f.tach, Math.floor(this.turns[i] * 4) % 2);
    });
  }
}
