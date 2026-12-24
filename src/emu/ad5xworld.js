// SPDX-License-Identifier: GPL-3.0-or-later
// The Flashforge AD5X around its boards (kiln-ad5x-mainboard and
// kiln-ad5x-eboard): what crosses from one board to the other, and the bed
// weighing board on its host UART.
//
// The X switch is on the toolhead board (Kiln OS ad5x.cfg: !eboard:PA15,
// pressed reads low, at x 220); the head's x is the main board's (its
// motor angle 0, in mm). The lockstep host calls update() before it lets
// the boards run on, so the switch changes within one step of the head
// reaching it.
//
// The weighing board (Kiln OS ad5x_weight.py, docs/ad5x/bed-weighing-
// board.md) answers a line per command: H1 tares, H7 reads ("command H7
// ok. <raw> <grams> g"; ad5x_weight reads the fifth field, the grams).
// Here the load on the bed is the nozzle pushing it: the main board pulls
// the probe line when the nozzle is 0.05 mm into the plate (motor angle 2
// is z); the reading follows, 2 kg a mm, about what a hand press gave
// (660-1800 g) at the trip point. Its raw count is 56 a gram over 8709000.
//
// The cutter: a lever at the left of the frame, in front (Kiln OS ifs.cfg
// cut_gcode: the head goes to y cut_y_offset - 7.5, then left to x
// cut_x_offset - 2.5, unit.cfg's offsets 0). The head pushes it in from
// x 1 and it bottoms out at x -2, where the blade has gone through the
// strand (onCut). Its Hall sensor (eboard:PA2, ad5x.cfg's
// KILN_CUT_CALIBRATE) reads mid-scale at rest and falls as the lever goes
// in, flat past the bottom.

const EAGAIN = 6, POLLIN = 1, POLLOUT = 4;
const X_SWITCH = { port: 0, pin: 15 };
const X_SWITCH_AT = 220;
const RAW_ZERO = 8709000, RAW_PER_GRAM = 56, GRAMS_PER_MM = 2000;
const KNIFE_HALL = { port: 0, pin: 2 };
const LEVER_FROM = 1, LEVER_BOTTOM = -2, LEVER_Y = 0;
const HALL_REST = 32768, HALL_IN = 13107;

export class Ad5xWorld {
  /**
   * @param {{main: import('./kilnboard.js').KilnBoard, eboard: import('./kilnboard.js').KilnBoard}} o
   */
  constructor({ main, eboard }) {
    this.main = main;
    this.eboard = eboard;
    this.xPressed = null;
    this.hall = null;
    this.cut = false;
    /** @type {(() => void) | null} the blade went through (the IFS's strand) */
    this.onCut = null;
    this.e = null;
    /** @type {((mm: number) => void) | null} the extruder turned (the strand in its gears) */
    this.onExtrude = null;
    this.log = [];
  }

  /** The head's place: x, y (the head), z (the bed), mm */
  position() {
    return this.main.motorAngles(3);
  }

  update() {
    const [x] = this.position();
    const pressed = x >= X_SWITCH_AT;
    if (pressed !== this.xPressed) {
      this.xPressed = pressed;
      this.eboard.setInput(X_SWITCH.port, X_SWITCH.pin, pressed ? 0 : 1);
    }
    // the filament pushed, from the toolhead board's own steps
    const e = this.eboard.motorAngles(1)[0];
    if (this.e !== null && e !== this.e) this.onExtrude?.(e - this.e);
    this.e = e;
    this.knife();
  }

  /** The cutter lever: how far the head has it in, 0 to 1 */
  lever() {
    const [x, y] = this.position();
    if (y > LEVER_Y || x >= LEVER_FROM) return 0;
    return Math.min(1, (LEVER_FROM - x) / (LEVER_FROM - LEVER_BOTTOM));
  }

  knife() {
    const k = this.lever();
    const hall = Math.round(HALL_REST + (HALL_IN - HALL_REST) * k);
    if (hall !== this.hall) {
      this.hall = hall;
      this.eboard.setAnalog(KNIFE_HALL.port, KNIFE_HALL.pin, hall);
    }
    const bottomed = k >= 1;
    if (bottomed && !this.cut) {
      this.log.push('cutter: cut');
      this.onCut?.();
    }
    this.cut = bottomed;
  }

  /** grams on the bed now (the nozzle's push) */
  load() {
    const z = this.position()[2];
    return z < 0 ? -z * GRAMS_PER_MM : 0;
  }
}

/**
 * The weighing board at `path` (always there: it is part of the printer).
 * @param {any} FS  Pyodide's FS
 * @param {string} path  /dev/ad5x-weight (py/kiln_ad5x_config.py)
 * @param {number} minor  a device number free in klippyhost.js's 64:*
 * @param {() => number} load  grams on the bed
 */
export function addAd5xWeight(FS, path, minor, load) {
  let tare = 0, rx = [], tx = [];
  const send = (text) => { for (const b of new TextEncoder().encode(text + ' \r\n')) tx.push(b); };
  const command = (cmd) => {
    if (cmd === 'H1') { tare = load(); send('command H1 ok. tare done'); return; }
    if (cmd === 'H7') {
      const g = load() - tare;
      send(`command H7 ok. ${Math.round(RAW_ZERO + g * RAW_PER_GRAM)} ${Math.round(g / 20) * 20} g`);
      return;
    }
    if (cmd) send(`command ${cmd} ok.`);
  };
  const dev = FS.makedev(64, minor);
  FS.registerDevice(dev, {
    open() {},
    close() {},
    read(stream, buffer, offset, length) {
      if (!tx.length) throw new FS.ErrnoError(EAGAIN);
      const n = Math.min(length, tx.length);
      buffer.set(tx.slice(0, n), offset);
      tx = tx.slice(n);
      return n;
    },
    write(stream, buffer, offset, length) {
      for (const b of buffer.subarray(offset, offset + length)) {
        const c = b & 0xff;
        if (c === 10) { command(String.fromCharCode(...rx).trim()); rx = []; } else rx.push(c);
      }
      return length;
    },
    poll() { return POLLOUT | (tx.length ? POLLIN : 0); },
  });
  FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
  FS.mkdev(path, dev);
}
