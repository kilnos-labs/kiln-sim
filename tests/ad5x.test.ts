import { describe, expect, it } from 'vitest';
import { addAd5xIfs } from '../src/emu/ad5xifs.js';
import { Ad5xWorld, addAd5xWeight } from '../src/emu/ad5xworld.js';
import { ifsSetup, loadPeripherals } from '../src/peripherals';

// Pyodide's FS, as much of it as the devices use
function fakeFS() {
  const devices = new Map<number, any>();
  const nodes = new Map<string, number>();
  class ErrnoError extends Error { constructor(public errno: number) { super(`errno ${errno}`); } }
  return {
    ErrnoError, nodes,
    makedev: (ma: number, mi: number) => ma * 256 + mi,
    registerDevice: (dev: number, ops: any) => devices.set(dev, ops),
    mkdirTree: () => {},
    mkdev: (path: string, dev: number) => nodes.set(path, dev),
    unlink: (path: string) => { if (!nodes.delete(path)) throw new ErrnoError(44); },
    ops: (path: string) => devices.get(nodes.get(path)!),
  };
}

// a line to a device, and its answer ('' : none)
function ask(ops: any, line: string): string {
  const out = Int8Array.from(new TextEncoder().encode(line + '\r\n'));
  ops.write({}, out, 0, out.length);
  const buf = new Int8Array(1024);
  try {
    const n = ops.read({}, buf, 0, buf.length);
    return new TextDecoder().decode(Uint8Array.from(buf.subarray(0, n), (b) => b & 0xff)).trimEnd();
  } catch (e: any) {
    if (e.errno === 6) return ''; // EAGAIN
    throw e;
  }
}

const IFS = '/dev/ad5x-ifs';
function ifs(loaded = 0b0101) {
  const fs = fakeFS();
  const t = { now: 100 };
  const heads: boolean[] = [];
  const unit = addAd5xIfs(fs, IFS, 44, { loaded, clock: () => t.now, onHead: (p: boolean) => heads.push(p) });
  unit.plug(true);
  const ops = fs.ops(IFS);
  return { fs, t, unit, heads, ops, send: (l: string) => ask(ops, l) };
}

describe('the AD5X\'s IFS (ad5xifs.js)', () => {
  it('is Flashforge\'s four-channel firmware, and says which channels hold filament', () => {
    const { send, unit } = ifs();
    expect(send('F19')).toBe('F19 ok. four color. version: 3.0.7');
    expect(send('F13')).toMatch(/^F13 ok\. FFS_state: 5 silk_state: 5 chan: 0 /);
    unit.setSpool(2, true);
    expect(send('F13')).toMatch(/silk_state: 7 .*ffs_channels_insert: 2 /);
  });

  it('feeds a strand to the head\'s sensor in printer time; a stop holds it there', () => {
    const { send, unit, t, heads } = ifs();
    expect(send('F10 C3 L1000 S1200')).toBe('F10 ok. FFS channel 3 feeding.');
    t.now += 34; // 20 mm/s: 680 of 700 mm
    unit.refresh();
    expect(heads).toEqual([]);
    t.now += 2;
    unit.refresh();
    expect(heads).toEqual([true]);
    expect(send('F112')).toBe('F112 ok. yes.');
    const tip = unit.lanes()[2].tip;
    t.now += 10;
    expect(unit.lanes()[2].tip).toBe(tip);
  });

  it('once cut, the stock 60 mm pull clears the head; uncut it doesn\'t', () => {
    for (const cut of [true, false]) {
      const { send, unit, t } = ifs();
      send('F10 C1 L1000 S1200');
      t.now += 36;
      unit.refresh();
      send('F112');
      unit.extrude(200); // to the nozzle, no further
      expect(unit.lanes()[0].tip).toBe(790);
      if (cut) unit.cut();
      expect(unit.lanes()[0].tip).toBe(cut ? 725 : 790);
      send('F11 C1 L60 S600');
      t.now += 7;
      unit.refresh();
      expect(unit.head).toBe(!cut);
    }
  });

  it('an empty channel feeds nothing, and a long pull takes the spool out', () => {
    const { send, unit, t } = ifs();
    send('F10 C2 L1000 S1200');
    t.now += 60;
    unit.refresh();
    expect(unit.head).toBe(false);
    send('F11 C1 L600 S1200');
    t.now += 31;
    unit.refresh();
    expect(unit.lanes().map((l) => l.loaded)).toEqual([false, false, true, false]);
  });

  it('off, it is silent; its cable out, the port is gone and an open one fails', () => {
    const { fs, unit, ops, send } = ifs();
    unit.setPower(false);
    expect(send('F13')).toBe('');
    unit.setPower(true);
    unit.plug(false);
    expect(fs.nodes.has(IFS)).toBe(false);
    expect(() => send('F13')).toThrow('errno 29'); // EIO
    expect(ops.poll() & 8).toBe(8); // POLLERR
    unit.plug(true);
    expect(send('F19')).toMatch(/^F19 ok/);
  });

  it('is part of the AD5X only', () => {
    const s = loadPeripherals('ad5x');
    expect(ifsSetup(s, 'ad5x')).toEqual({ path: IFS, plugged: true, powered: true, spools: 0b0111 });
    expect(ifsSetup(s, 'flsunt1')).toBeUndefined();
  });
});

describe('between the AD5X\'s boards (ad5xworld.js)', () => {
  function world() {
    const at = [110, 110, 200];
    const pins = new Map<string, number>(), analog = new Map<string, number>();
    const filament = [0];
    const eboard = {
      motorAngles: () => filament,
      setInput: (port: number, pin: number, v: number) => pins.set(`${port}.${pin}`, v),
      setAnalog: (port: number, pin: number, v: number) => analog.set(`${port}.${pin}`, v),
    };
    const w = new Ad5xWorld({ main: { motorAngles: () => at }, eboard } as never);
    const go = (x: number, y: number, z = 10) => { at.splice(0, 3, x, y, z); w.update(); };
    return { w, go, pins, analog, filament };
  }

  it('the X switch on the toolhead board closes with the head at x 220', () => {
    const { go, pins } = world();
    go(219.9, 100);
    expect(pins.get('0.15')).toBe(1);
    go(220, 100);
    expect(pins.get('0.15')).toBe(0);
  });

  it('the cutter\'s lever goes in from x 1 in front, and cuts once at its bottom', () => {
    const { w, go, analog } = world();
    let cuts = 0;
    w.onCut = () => { cuts++; };
    go(-2, 50); // not in front: past the lever
    expect(analog.get('0.2')).toBe(32768);
    go(-0.5, -7);
    expect(analog.get('0.2')).toBeLessThan(32768);
    expect(cuts).toBe(0);
    go(-2, -7);
    go(-2.4, -7);
    expect(analog.get('0.2')).toBe(13107);
    expect(cuts).toBe(1);
  });

  it('the extruder\'s own steps move the strand', () => {
    const { w, go, filament } = world();
    const moved: number[] = [];
    w.onExtrude = (mm) => { moved.push(mm); };
    filament[0] = 5;
    go(110, 110); // the first look: where it starts
    filament[0] = 25;
    go(110, 110);
    go(110, 110);
    filament[0] = 20;
    go(110, 110);
    expect(moved).toEqual([20, -5]);
  });

  it('the weighing board tares and reads the nozzle\'s push', () => {
    const { w, go } = world();
    const fs = fakeFS();
    addAd5xWeight(fs, '/dev/ad5x-weight', 43, () => w.load());
    const send = (l: string) => ask(fs.ops('/dev/ad5x-weight'), l);
    go(110, 110, 5);
    expect(send('H1')).toMatch(/^command H1 ok/);
    expect(send('H7')).toBe('command H7 ok. 8709000 0 g');
    go(110, 110, -0.1);
    expect(send('H7').split(' ')[4]).toBe('200');
  });
});
