// A Flashforge VDS filament dryer on a USB to RS-485 adapter (115200 8N1),
// as a device in Pyodide's FS: a driver talks to it as to the real dryer.
// Two chambers, A and B, each with a heater, a fan and a humidity sensor;
// its text commands (M10-M22, written down in PROTOCOL.md at
// github.com/DIEHARDave/ff-vds: every reply a line "M<n> ok. ...", a bad
// command no reply at all); and its bootloader (M17, then the 1030-byte frames of an update), so a
// firmware update runs as on the dryer.
//
// The chambers are a model, not the VDS's firmware: the temperature climbs
// to the target and falls back to the room's, the humidity falls while it
// dries and creeps back to the room's after; the screen value (M14 v3) is
// the target while the real one is within 2 C of it, as the firmware shows
// it. Humidity mode starts a chamber when its humidity passes the chamber's
// limit (M21 A/B) and stops it 5 % below. The page can break a chamber's
// sensor, thermistor or fan (setFault) to see the faults (v7-v10).
//
// This file may be distributed under the terms of the GNU GPLv3 license.

const EAGAIN = 6, EIO = 29, POLLIN = 1, POLLOUT = 4, POLLERR = 8;
const SOH = 0x01, EOT = 0x04, ACK = 0x06, NAK = 0x15;
const ROOM_C = 22;
const DRY_RH = 8;        // what a long run dries a chamber to (%)
const HEAT_PER_S = 0.03; // C a second toward the target (about 1.8 C a minute)
const COOL_TAU = 600;    // s: the chamber's cooling to the room
const DRY_TAU = 1800;    // s: humidity's fall while heating
const WET_TAU = 7200;    // s: humidity's creep back after
const DEFAULT_VERSION = 'V1.0.3_2026.9.28_Alpha'; // what the testers' VDS reported
// build dates of the images Flashforge shipped (their M16 text is printf'd
// from numbers in the code, so not in the image as text)
const BUILDS = { '2026.10.22': '1.0.5' };
// faults: the M14 value each sets (v7-v10) and whether it ends a run
export const FAULTS = ['humidity', 'thermistor', 'temperature', 'fan'];

const defaults = () => ({
  limits: [50, 30], sound: 1, notify: 1,
  presets: [[50, 480], [60, 480], [80, 480]],
});

function crc16(data) {
  let crc = 0;
  for (const b of data) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

function chamber() {
  return {
    state: 0,      // v1: 0 idle, 1 drying by humidity mode, 2 timed drying
    control: 0,    // v0: 0 idle, 2 drying, 3 paused
    temp: ROOM_C,  // the real temperature (C)
    rh: 45,        // relative humidity (%)
    target: 0,     // C
    endsAt: 0,     // s on the dryer's clock (remaining = v4)
    humidityMode: 0, // v5
    total: 0,      // v6: minutes dried, all runs
    dried: 0,      // s dried toward the next total minute
    fault: '',     // one of FAULTS, or ''
  };
}

/**
 * The dryer at `path` (made when plugged in, gone when not).
 * @param {any} FS  Pyodide's FS
 * @param {string} path  e.g. /dev/ttyUSB0
 * @param {number} minor  a device number free in klippyhost.js's 64:*
 * @param {{now: () => number, version?: string, roomRh?: number}} opts
 *   now: seconds (the printer's clock)
 */
export function addVds(FS, path, minor, opts) {
  const now = opts.now;
  let version = opts.version ?? DEFAULT_VERSION;
  let roomRh = opts.roomRh ?? 45;
  let rate = 1; // the dryer's clock against the printer's (the page's fast-forward)
  const ch = [chamber(), chamber()];
  ch.forEach((c) => { c.rh = roomRh; });
  let config = defaults();
  let fan = 0; // M18: the fan bits (inverted on the dryer: C0 sets them)
  let clock = 0, last = now(); // the dryer's own clock (s)
  let plugged = false, gone = false;
  let rx = [], tx = [];
  // the bootloader: after M17, until an image is written (or forever)
  let boot = false, synced = false, blocks = new Map(), muteUntil = 0;
  const log = [];

  const send = (text) => { for (const b of new TextEncoder().encode(text + '\r\n')) tx.push(b); };
  const v105 = () => {
    const m = /^V(\d+)\.(\d+)\.(\d+)/.exec(version);
    return !!m && (+m[1] > 1 || (+m[1] === 1 && (+m[2] > 0 || +m[3] >= 5)));
  };

  // The chambers over dt seconds of the dryer's clock
  function step(dt) {
    for (const c of ch) {
      const heating = c.control === 2 && c.fault !== 'thermistor' && c.fault !== 'fan';
      if (heating) {
        c.temp += Math.sign(c.target - c.temp) * Math.min(Math.abs(c.target - c.temp), HEAT_PER_S * dt);
        c.rh = DRY_RH + (c.rh - DRY_RH) * Math.exp(-dt / DRY_TAU);
        c.dried += dt;
        while (c.dried >= 60) { c.dried -= 60; c.total++; }
      } else {
        c.temp = ROOM_C + (c.temp - ROOM_C) * Math.exp(-dt / COOL_TAU);
        c.rh = roomRh + (c.rh - roomRh) * Math.exp(-dt / WET_TAU);
      }
      // a timed run ends; a humidity-mode run when dry enough
      if (c.state === 2 && clock >= c.endsAt) stop(c);
      const limit = config.limits[ch.indexOf(c)];
      if (c.state === 1 && c.rh <= limit - 5) stop(c);
      if (c.state === 0 && c.humidityMode && !c.fault && c.rh > limit) {
        start(c, config.presets[0][0], 0);
        c.state = 1;
      }
      // a fault that ends the run: the thermistor's and the fan's; the
      // temperature's too from firmware 1.0.5 on
      if (c.state && (c.fault === 'thermistor' || c.fault === 'fan' || (c.fault === 'temperature' && v105()))) stop(c);
    }
  }
  function tick() {
    const t = now();
    let dt = (t - last) * rate;
    last = t;
    while (dt > 0) { const d = Math.min(dt, 30); clock += d; step(d); dt -= d; }
  }
  function start(c, target, minutes) {
    c.state = 2; c.control = 2; c.target = target;
    c.endsAt = clock + minutes * 60;
  }
  function stop(c) {
    c.state = 0; c.control = 0; c.target = 0; c.endsAt = 0;
  }
  // M14 v3: what the dryer's screen shows
  function shown(c) {
    if (c.fault === 'thermistor') return 0;
    let t = c.temp;
    if (c.control === 2 && Math.abs(t - c.target) <= 2) t = c.target;
    else if (c.control === 2 && Math.abs(t - c.target) <= 4) t = (t + c.target) / 2;
    if (v105()) { if (t > 89) t -= 4; else if (t > 85) t = 85; }
    return Math.round(t);
  }
  function block(c, name) {
    const remaining = c.state === 2 ? Math.max(0, Math.ceil((c.endsAt - clock) / 60)) : 0;
    const f = (k) => (c.fault === k ? 1 : 0);
    return `${name}:${c.control} ${c.state} ${Math.round(c.rh)} ${shown(c)} ${remaining} ${c.humidityMode} ${c.total}`
      + ` ${f('humidity')} ${f('thermistor')} ${f('temperature')} ${f('fan')}`;
  }
  const which = (w) => {
    const c = w.C;
    return c === 0 ? [ch[0]] : c === 1 ? [ch[1]] : c === 2 ? ch : null;
  };

  // One command line in the application. null: no reply (a bad command)
  function command(line) {
    const words = line.trim().split(/\s+/);
    const cmd = words[0];
    const w = {};
    for (const x of words.slice(1)) {
      const v = Number(x.slice(1));
      if (/^[A-Z]$/.test(x[0]) && x.length > 1 && Number.isFinite(v)) w[x[0]] = v;
    }
    switch (cmd) {
      case 'M10': {
        const cs = which(w);
        if (!cs || !(w.L >= 45 && w.L <= 85) || !(w.S >= 60 && w.S <= 2880)) return null;
        for (const c of cs) { if (c.fault === 'thermistor' || c.fault === 'fan') continue; start(c, w.L, w.S); }
        return 'M10 ok.';
      }
      case 'M11': {
        const cs = which(w);
        if (!cs) return null;
        cs.forEach(stop);
        return 'M11 ok.';
      }
      case 'M12': { // pause: heater off; the timer keeps counting (as seen on 1.0.3)
        const cs = which(w);
        if (!cs) return null;
        for (const c of cs) if (c.state) c.control = 3;
        return 'M12 ok.';
      }
      case 'M13': {
        const cs = which(w);
        if (!cs || (w.L !== 0 && w.L !== 1)) return null;
        for (const c of cs) { c.humidityMode = w.L; if (!w.L && c.state) stop(c); }
        return 'M13 ok.';
      }
      case 'M14':
        return `M14 ok. 0 ${block(ch[0], 'A')} ${block(ch[1], 'B')}`;
      case 'M15':
        if (words.length === 1) ch.forEach((c) => { c.total = 0; c.dried = 0; });
        return 'M15 ok.';
      case 'M16':
        return `M16 ok. ${version}`;
      case 'M17': // into the bootloader; no reply (the wiki's VDS 1.0.1)
        boot = true; synced = false; blocks = new Map();
        muteUntil = now() + 0.2;
        return null;
      case 'M18':
        if (w.C !== 0 && w.C !== 1) return null;
        fan = w.C ? 0 : 3;
        return 'M18 ok.';
      case 'M20':
        config = defaults();
        ch.forEach((c) => { stop(c); c.humidityMode = 0; });
        return 'M20 ok.';
      case 'M21': {
        if (![...'ABCDEFGHIJ'].every((k) => k in w)) return null;
        config = { limits: [w.A, w.B], sound: w.C ? 1 : 0, notify: w.D ? 1 : 0,
                   presets: [[w.E, w.F], [w.G, w.H], [w.I, w.J]] };
        return 'M21 ok.';
      }
      case 'M22': {
        const p = config.presets;
        return `M22 ok. ${config.limits[0]} ${config.limits[1]} ${config.sound} ${config.notify}`
          + ` ${p[0][0]} ${p[0][1]} ${p[1][0]} ${p[1][1]} ${p[2][0]} ${p[2][1]}`;
      }
      default:
        return null; // M19 and anything else: nothing
    }
  }

  // The bootloader: 'C' syncs, frames are written, EOT starts the new image
  function bootStep() {
    const b = rx[0];
    if (b === 0x43) { // 'C'
      rx.shift();
      synced = true;
      tx.push(ACK);
      return true;
    }
    if (b === SOH && synced) {
      if (rx.length < 1030) return false;
      const f = rx.splice(0, 1030);
      const seq = f[1], count = f[2] | (f[3] << 8);
      const data = f.slice(4, 1028);
      const crc = f[1028] | (f[1029] << 8);
      if (count > 1024 || crc !== crc16(data)) { tx.push(NAK); return true; }
      blocks.set(seq, data.slice(0, count));
      tx.push(ACK);
      return true;
    }
    if (b === EOT && synced) {
      rx.shift();
      tx.push(ACK);
      const image = [...blocks.keys()].sort((x, y) => x - y).flatMap((k) => blocks.get(k));
      version = versionOf(image) ?? version;
      log.push(`flashed ${image.length} bytes: ${version}`);
      boot = false; synced = false;
      return true;
    }
    if (b === 0x4d) { // a text command while in the bootloader: M14 says so
      const nl = rx.indexOf(0x0a);
      if (nl < 0) return false;
      const line = new TextDecoder().decode(Uint8Array.from(rx.splice(0, nl + 1))).trim();
      if (line.startsWith('M14')) send('M14 Boot');
      return true;
    }
    rx.shift(); // noise
    return true;
  }

  function parse() {
    for (;;) {
      if (!rx.length) return;
      if (boot) { if (!bootStep()) return; continue; }
      const nl = rx.indexOf(0x0a);
      if (nl < 0) { if (rx.length > 512) rx = []; return; }
      const line = new TextDecoder().decode(Uint8Array.from(rx.splice(0, nl + 1)));
      tick();
      const reply = command(line);
      if (reply !== null) send(reply);
    }
  }

  const dev = FS.makedev(64, minor);
  FS.registerDevice(dev, {
    open() {},
    close() {},
    read(stream, buffer, offset, length) {
      if (gone) throw new FS.ErrnoError(EIO);
      if (!tx.length) throw new FS.ErrnoError(EAGAIN);
      const n = Math.min(length, tx.length);
      buffer.set(tx.slice(0, n), offset);
      tx = tx.slice(n);
      return n;
    },
    write(stream, buffer, offset, length) {
      if (gone) throw new FS.ErrnoError(EIO);
      if (now() < muteUntil) return length; // restarting into the bootloader: not listening
      // (Emscripten's heap view is signed: 0xFF comes as -1)
      for (const b of buffer.subarray(offset, offset + length)) rx.push(b & 0xff);
      parse();
      return length;
    },
    poll() { return gone ? POLLIN | POLLERR : POLLOUT | (tx.length ? POLLIN : 0); },
  });

  return {
    /** Plug the adapter in (its device appears) or pull it */
    plug(on) {
      if (on === plugged) return;
      plugged = on;
      if (on) {
        gone = false; rx = []; tx = [];
        FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
        FS.mkdev(path, dev);
      } else {
        gone = true;
        try { FS.unlink(path); } catch { /* not there */ }
      }
    },
    /** A chamber's fault (FAULTS) or none ('') */
    setFault(i, fault) { tick(); ch[i].fault = FAULTS.includes(fault) ? fault : ''; },
    /** The room's humidity (%), where an idle chamber creeps back to */
    setRoomHumidity(rh) { tick(); roomRh = Math.max(5, Math.min(95, rh)); },
    /** The dryer's clock against the printer's (1: real time) */
    setRate(r) { tick(); rate = Math.max(1, r); },
    /** What the page shows: both chambers as the dryer sees them */
    view() {
      tick();
      return {
        version, boot, fan, rate, roomRh,
        chambers: ch.map((c) => ({
          state: c.state, paused: c.control === 3, temp: Math.round(c.temp * 10) / 10, shown: shown(c),
          rh: Math.round(c.rh), target: c.target, humidityMode: !!c.humidityMode, total: c.total, fault: c.fault,
          remaining: c.state === 2 ? Math.max(0, Math.ceil((c.endsAt - clock) / 60)) : 0,
        })),
        log: log.splice(0),
      };
    },
    get plugged() { return plugged; },
  };
}

// The version an image says it is: the text, or a known build's date
function versionOf(image) {
  const s = String.fromCharCode(...image.map((b) => (b >= 32 && b < 127 ? b : 0)));
  const lit = /V\d+\.\d+\.\d+_[0-9.]+_[A-Za-z]+/.exec(s);
  if (lit) return lit[0];
  const fmt = /V%d\.%d\.%d_([0-9.]+)_([A-Za-z]+)/.exec(s);
  if (fmt && BUILDS[fmt[1]]) return `V${BUILDS[fmt[1]]}_${fmt[1]}_${fmt[2]}`;
  return null;
}
