// SPDX-License-Identifier: GPL-3.0-or-later
// The Flashforge AD5X's IFS on its own port (/dev/ad5x-ifs, the printer's
// ttyS4 in Kiln OS ifs.cfg), running Flashforge's firmware, as Kiln OS
// drives it by default: ifs.py's serial mode, one line per F-command. The
// unit is a model, after Kiln OS docs/ad5x/ifs-protocol.md: enough to
// drive ifs.py through selects, loads, unloads, stops and ejects, not a
// byte-exact copy of the stock firmware.
//
// Each channel's strand has its tip (mm from where it rests to the head's
// filament sensor, HEAD_MM): feeds and pulls move it, and so does the
// extruder once the strand is in its gears (extrude()). onHead tells when
// a tip reaches the head sensor or leaves it: the AD5X's sensor is an ADC
// on the toolhead board ([temperature_sensor filamentValue] on PA3), read as
// filament present below 0.30 of full scale (ifs.cfg).
//
// Time is the emulated printer's (clock(): seconds), as klippy's is.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

const EAGAIN = 6, EIO = 29, POLLIN = 1, POLLOUT = 4, POLLERR = 8;
export const STATE_READY = 5, STATE_FAULT = 0x7f;
const STRIDE = 11, FEEDING = 10, RELEASING = 12, EXITING = 14;
// the AD5X: the IFS's outlets to the head sensor through the tube (assumed
// 700 mm: ifs.cfg loads up to load_length 1000 and stops at the sensor);
// the sensor to the nozzle, about ifs.cfg's push_length 90
const HEAD_MM = 700, NOZZLE_MM = 90;
// the extruder's gears hold a strand this far before the sensor and on
const GRIP_MM = 20;
// the blade, this far past the head's sensor: what is past it stays in
// the nozzle, the strand ends here (within stock's 60 mm unload pull)
const CUT_MM = 25;

/** The IFS: four channels, one command at a time */
export class IfsUnit {
  /**
   * @param {() => number} clock seconds
   * @param {{loaded?: number, maxTip?: number}} [o] loaded: bit n = channel
   *   n+1 has a spool; maxTip: as far as a strand goes, mm past its rest
   */
  constructor(clock, o = {}) {
    this.clock = clock;
    this.maxTip = o.maxTip ?? Infinity; // the nozzle, mm past the rest
    this.present = true; // powered and on the bus
    this.state = STATE_READY;
    this.chan = 0;
    this.silk = o.loaded ?? 0; // bit n = channel n+1 has filament
    this.insert = 0; // new-spool flags (F22/F23)
    this.stall = 0;
    this.busyUntil = 0;
    this.after = null; // what happens when the move ends
    this.tip = [0, 0, 0, 0]; // each strand's tip, mm past its rest
    this.move = null; // {ch, mmPerS, t0, tip0, len}
    this.irun = { 1: 16, 2: 16 };
  }

  /** A strand's tip now (mm past its rest) */
  tipAt(ch) {
    const m = this.move;
    if (!m || m.ch !== ch) return this.tip[ch - 1];
    const t = Math.min(this.clock(), m.t0 + Math.abs(m.len / m.mmPerS));
    return Math.min(this.maxTip, Math.max(0, m.tip0 + m.mmPerS * (t - m.t0)));
  }

  /** The extruder moved a strand: its tip by mm (+ in, - out) */
  shift(ch, mm) {
    this.tip[ch - 1] = Math.min(this.maxTip, Math.max(0, this.tip[ch - 1] + mm));
  }

  _stopMove() {
    const m = this.move;
    if (!m) return;
    this.tip[m.ch - 1] = this.tipAt(m.ch);
    this.move = null;
  }

  _startMove(state, seconds, after = null) {
    this._stopMove();
    this.state = state;
    this.busyUntil = this.clock() + seconds;
    this.after = after;
  }

  tick() {
    if (this.state !== STATE_READY && this.state !== STATE_FAULT && this.clock() >= this.busyUntil) {
      this._stopMove();
      const after = this.after;
      this.after = null;
      this.state = STATE_READY;
      if (after) after();
    }
  }

  // The card's controls
  insertSpool(ch) { this.silk |= 1 << (ch - 1); this.insert |= 1 << (ch - 1); }
  removeSpool(ch) {
    if (this.move?.ch === ch) this._stopMove();
    this.silk &= ~(1 << (ch - 1));
    this.tip[ch - 1] = 0;
  }
  loaded(ch) { return !!(this.silk >> (ch - 1) & 1); }

  /** One command line: its reply (no line ending), or null (silent) */
  handle(line) {
    this.tick();
    const m = /F(\d+)/.exec(line);
    if (!m) return null;
    const f = +m[1];
    const p = {};
    for (const [, k, v] of line.matchAll(/\b([CLSTID])(-?\d+(?:\.\d+)?)/g)) p[k] = +v;
    return this._handle(f, Math.trunc(p.C ?? 0), p);
  }

  _status() {
    return `F13 ok. FFS_state: ${this.state} silk_state: ${this.silk} chan: ${this.chan} `
      + `ffs_channels_insert: ${this.insert} stall_state: ${this.stall} `
      + 'jinsi_GCONF: 000001c0 qiehuan_GCONF: 000001c0';
  }

  _handle(f, c, p) {
    switch (f) {
      case 13: return this._status();
      case 19: return 'F19 ok. four color. version: 3.0.7';
      case 20: return 'F20 ok.';
      case 21: {
        const s = [0, 1, 2, 3].map(i => (this.silk >> i & 1 ? 3800 : 200));
        return `F21 ok.\r\n silk: ${s.join(' ')} \r\n stall: 0 0 0 0`;
      }
      case 22: return `F22 ok. ffs_channels_insert: ${this.insert}`;
      case 14: return `F14 ok. stall: ${[0, 1, 2, 3].map(i => this.stall >> i & 1).join(' ')}`;
      case 15:
        this._stopMove();
        this.state = STATE_READY; this.stall = 0; this.after = null;
        return 'F15 ok.';
      case 18: this._startMove(1, 0.3); return 'F18 ok';
      case 24:
        if (!(c >= 1 && c <= 4)) return 'F24 ok. no chan.';
        this.chan = c; this._startMove(1, 0.5);
        return `F24 ok. chan ${c}.`;
      case 23:
        if (!(c >= 1 && c <= 4)) return 'F23 ok. no chan.';
        this.insert &= ~(1 << (c - 1));
        return `F23 ok. chan ${c}.`;
      case 42: {
        const t = Math.trunc(p.T ?? 0), i = Math.trunc(p.I ?? 0);
        this.irun[t] = Math.max(0, Math.min(31, i));
        return `F42 ok.stepper_motor: ${t} stepper_motor_irun: ${this.irun[t] ?? 0}`;
      }
      case 112:
        if (this.state === STATE_FAULT) return 'F112 ok. error.';
        this._stopMove();
        this.state = STATE_READY; this.after = null;
        return 'F112 ok. yes.';
      case 10: case 11: case 39: {
        const ch = c || this.chan;
        if (this.state !== STATE_READY) return `F${f} ok. FFS not ready.`;
        if (!ch) return `F${f} ok. No channel selected.`;
        if (!(ch >= 1 && ch <= 4)) return `F${f} ok. FFS channel not exist.`;
        if (f === 39) {
          this._startMove(RELEASING + STRIDE * (ch - 1), 0.3);
          return `F39 ok. FFS channel ${ch} release.`;
        }
        const len = Math.abs(p.L ?? 100);
        const mmPerMin = p.S || 600;
        const seconds = len / mmPerMin * 60;
        const mmPerS = mmPerMin / 60 * (f === 10 ? 1 : -1);
        if (f === 10) {
          this._startMove(FEEDING + STRIDE * (ch - 1), seconds);
          // an empty lane turns its gears with nothing in them
          if (this.loaded(ch)) this.move = { ch, mmPerS, t0: this.clock(), tip0: this.tip[ch - 1], len };
          return `F10 ok. FFS channel ${ch} feeding.`;
        }
        // a long pull takes the strand out of the IFS (an eject)
        const after = len >= 500 ? () => this.removeSpool(ch) : null;
        this._startMove(EXITING + STRIDE * (ch - 1), seconds, after);
        if (this.loaded(ch)) this.move = { ch, mmPerS, t0: this.clock(), tip0: this.tip[ch - 1], len };
        return `F11 ok. FFS channel ${ch} exiting.`;
      }
      default: return null;
    }
  }
}

/**
 * @param {any} FS Pyodide's FS
 * @param {string} path /dev/ad5x-ifs
 * @param {number} minor a device number free in klippyhost.js's 64:*
 * @param {{clock: () => number, loaded?: number, onHead?: (present: boolean) => void}} o
 */
export function addAd5xIfs(FS, path, minor, o) {
  const clock = o.clock;
  const unit = new IfsUnit(clock, { loaded: o.loaded ?? 0, maxTip: HEAD_MM + NOZZLE_MM });
  let plugged = false, gone = false;
  let rx = '', tx = [];
  let head = false;
  const enc = new TextEncoder();

  const refresh = () => {
    unit.tick();
    const now = unit.present && [1, 2, 3, 4].some((ch) => unit.tipAt(ch) >= HEAD_MM);
    if (now !== head) { head = now; o.onHead?.(now); }
  };
  const line = (l) => {
    if (!unit.present) return; // switched off: no answer
    const reply = unit.handle(l.replace(/\r$/, ''));
    if (reply != null) tx.push(...enc.encode(reply), 13, 10);
  };

  const dev = FS.makedev(64, minor);
  FS.registerDevice(dev, {
    open() {},
    close() {},
    read(stream, buffer, offset, length) {
      if (gone) throw new FS.ErrnoError(EIO);
      refresh();
      if (!tx.length) throw new FS.ErrnoError(EAGAIN);
      const k = Math.min(length, tx.length);
      buffer.set(tx.slice(0, k), offset);
      tx = tx.slice(k);
      return k;
    },
    write(stream, buffer, offset, length) {
      if (gone) throw new FS.ErrnoError(EIO);
      refresh();
      for (const v of buffer.subarray(offset, offset + length)) {
        const ch = String.fromCharCode(v & 0xff);
        if (ch === '\n') { line(rx); rx = ''; } else rx += ch;
      }
      return length;
    },
    poll() {
      if (gone) return POLLIN | POLLERR;
      refresh();
      return POLLOUT | (tx.length ? POLLIN : 0);
    },
  });

  return {
    unit,
    headMm: HEAD_MM,
    /** The IFS's cable in (its port answers) or out */
    plug(on) {
      if (on === plugged) return;
      plugged = on;
      if (on) {
        gone = false; rx = ''; tx = [];
        FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
        FS.mkdev(path, dev);
      } else {
        gone = true;
        try { FS.unlink(path); } catch { /* not there */ }
      }
    },
    get plugged() { return plugged; },
    get head() { return head; },
    refresh,
    /** The cutter went through: a strand in the head ends at the blade */
    cut() {
      for (let ch = 1; ch <= 4; ch++) {
        const tip = unit.tipAt(ch);
        if (unit.loaded(ch) && tip > HEAD_MM + CUT_MM) unit.shift(ch, HEAD_MM + CUT_MM - tip);
      }
      refresh();
    },
    /** The extruder moved mm (E, + in): the strand in its gears follows */
    extrude(mm) {
      if (!mm) return;
      let best = null;
      for (let ch = 1; ch <= 4; ch++) {
        const tip = unit.tipAt(ch);
        // a strand the IFS is moving goes with the IFS
        if (unit.move?.ch === ch) continue;
        if (unit.loaded(ch) && tip >= HEAD_MM - GRIP_MM && (!best || tip > best.tip)) best = { ch, tip };
      }
      if (!best) return;
      // a retract lets go of the strand where it leaves the gears
      unit.shift(best.ch, Math.max(mm, HEAD_MM - GRIP_MM - best.tip));
      refresh();
    },
    /** Each channel: what the card shows */
    lanes() {
      return [1, 2, 3, 4].map((ch) => ({
        lane: ch, present: unit.present, loaded: unit.loaded(ch),
        tip: Math.round(unit.tipAt(ch)), state: unit.state, chan: unit.chan,
      }));
    },
    /** A spool in or out of channel lane (1-4) */
    setSpool(lane, on) {
      if (on && !unit.loaded(lane)) unit.insertSpool(lane);
      else if (!on && unit.loaded(lane)) unit.removeSpool(lane);
    },
    /** The IFS powered or not */
    setPower(on) { unit.present = on; },
  };
}
