import { describe, expect, it } from 'vitest';
import { addPn532, ntag215, openspoolNdef, uidFor } from '../src/emu/pn532.js';

// Pyodide's FS, as much of it as the reader uses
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

// a command as a PN532 driver frames it: wakeup run, preamble, D4
function command(cmd: number, params: number[] = []): Int8Array {
  const body = [0xd4, cmd, ...params];
  const sum = body.reduce((a, b) => a + b, 0);
  const f = [0x55, 0x55, ...Array(14).fill(0), 0x00, 0x00, 0xff, body.length, (-body.length) & 0xff,
    ...body, (-sum) & 0xff, 0x00];
  return Int8Array.from(f.map((b) => (b > 127 ? b - 256 : b))); // Emscripten's heap view is signed
}

function talk(fs: ReturnType<typeof fakeFS>, path: string, cmd: number, params: number[] = []): number[] {
  const ops = fs.ops(path);
  const stream = {};
  const out = command(cmd, params);
  ops.write(stream, out, 0, out.length);
  const buf = new Int8Array(512);
  const n = ops.read(stream, buf, 0, buf.length);
  const bytes = Array.from(buf.subarray(0, n), (b) => b & 0xff);
  expect(bytes.slice(0, 6)).toEqual([0x00, 0x00, 0xff, 0x00, 0xff, 0x00]); // ACK
  const len = bytes[9];
  return bytes.slice(11, 11 + len); // D5, cmd+1, data...
}

describe('PN532 (pn532.js)', () => {
  it('answers a driver\'s open: SAM, firmware v1.6, RF settings', () => {
    const fs = fakeFS();
    addPn532(fs, '/dev/ttyUSB0', 40).plug(true);
    expect(talk(fs, '/dev/ttyUSB0', 0x14, [1, 0x14, 1])).toEqual([0xd5, 0x15]);
    expect(talk(fs, '/dev/ttyUSB0', 0x02)).toEqual([0xd5, 0x03, 0x32, 1, 6, 7]);
    expect(talk(fs, '/dev/ttyUSB0', 0x32, [5, 0xff, 1, 2])).toEqual([0xd5, 0x33]);
  });

  it('lists a tag laid on it and reads its pages', () => {
    const fs = fakeFS();
    const r = addPn532(fs, '/dev/ttyUSB0', 40);
    r.plug(true);
    expect(talk(fs, '/dev/ttyUSB0', 0x4a, [1, 0])).toEqual([0xd5, 0x4b, 0]);
    const uid = uidFor('x');
    r.setTag({ uid, memory: ntag215(uid, openspoolNdef({ type: 'PLA', color_hex: 'FF0000' })) });
    expect(talk(fs, '/dev/ttyUSB0', 0x4a, [1, 0])).toEqual([0xd5, 0x4b, 1, 1, 0, 0x44, 0, 7, ...uid]);
    const page3 = talk(fs, '/dev/ttyUSB0', 0x40, [1, 0x30, 3]);
    expect(page3.slice(0, 3)).toEqual([0xd5, 0x41, 0]);
    expect(page3.slice(3, 7)).toEqual([0xe1, 0x10, 0x3e, 0]); // NTAG215's capability container
    expect(page3[7]).toBe(0x03); // the NDEF TLV, page 4
    const text = new TextDecoder().decode(Uint8Array.from(
      [4, 8, 12, 16, 20, 24, 28].flatMap((p) => talk(fs, '/dev/ttyUSB0', 0x40, [1, 0x30, p]).slice(3))));
    expect(text).toContain('"protocol":"openspool"');
    expect(text).toContain('"color_hex":"FF0000"');
  });

  it('writes a page (NFC_WRITE) and says so', () => {
    const fs = fakeFS();
    const written: number[][] = [];
    const r = addPn532(fs, '/dev/ttyUSB0', 40, (t: { memory: Uint8Array }) => written.push(Array.from(t.memory.subarray(16, 20))));
    r.plug(true);
    const uid = uidFor('blank');
    r.setTag({ uid, memory: ntag215(uid, []) });
    talk(fs, '/dev/ttyUSB0', 0x4a, [1, 0]);
    expect(talk(fs, '/dev/ttyUSB0', 0x40, [1, 0xa2, 4, 1, 2, 3, 4])).toEqual([0xd5, 0x41, 0]);
    expect(written).toEqual([[1, 2, 3, 4]]);
  });

  it('a LaneTag Bridge command gets a plain PN532\'s syntax error', () => {
    const fs = fakeFS();
    addPn532(fs, '/dev/ttyUSB0', 40).plug(true);
    const ops = fs.ops('/dev/ttyUSB0');
    const out = command(0xf0);
    ops.write({}, out, 0, out.length);
    const buf = new Int8Array(64);
    const n = ops.read({}, buf, 0, buf.length);
    expect(Array.from(buf.subarray(6, n), (b) => b & 0xff)).toEqual([0, 0, 0xff, 1, 0xff, 0x7f, 0x81, 0]);
  });

  it('unplugged: the open port fails, the device is gone', () => {
    const fs = fakeFS();
    const r = addPn532(fs, '/dev/ttyUSB0', 40);
    r.plug(true);
    const ops = fs.ops('/dev/ttyUSB0');
    r.plug(false);
    expect(fs.nodes.has('/dev/ttyUSB0')).toBe(false);
    expect(() => ops.read({}, new Int8Array(8), 0, 8)).toThrow('errno 29');
  });

  it('as a PN532 it answers the bridge\'s commands with a syntax error', () => {
    const fs = fakeFS();
    addPn532(fs, '/dev/ttyUSB0', 40).plug(true);
    const ops = fs.ops('/dev/ttyUSB0');
    const out = command(0xf0);
    ops.write({}, out, 0, out.length);
    const buf = new Int8Array(64);
    const n = ops.read({}, buf, 0, buf.length);
    expect(Array.from(buf.subarray(6, n), (b) => b & 0xff)).toEqual([0x00, 0x00, 0xff, 0x01, 0xff, 0x7f, 0x81, 0x00]);
  });

  it('as a LaneTag Bridge: BridgeInfo, a scale\'s weight, tare', () => {
    const fs = fakeFS();
    let t = 0;
    const r = addPn532(fs, '/dev/ttyACM0', 42, () => {}, { bridge: true, now: () => t });
    r.plug(true);
    const info = talk(fs, '/dev/ttyACM0', 0xf0);
    expect(info.slice(0, 2)).toEqual([0xd5, 0xf1]);
    expect(String.fromCharCode(...info.slice(2, 13))).toBe('RFIDNFC2USB');
    expect(info.slice(13, 16)).toEqual([2, 1, 0x02]); // protocol 2, a PN532, a scale
    const status = () => JSON.parse(String.fromCharCode(...talk(fs, '/dev/ttyACM0', 0xfc).slice(2)));
    t = 5000;
    r.setWeight(1020);
    expect(status()).toMatchObject({ source: 'hx711', state: 'connected', grams: 1020, settled: false, moves: 1 });
    t += 2000;
    expect(status()).toMatchObject({ grams: 1020, settled: true });
    r.setWeight(3);
    t += 2000;
    expect(talk(fs, '/dev/ttyACM0', 0xfe, [...new TextEncoder().encode('{"tare":true}')])).toEqual([0xd5, 0xff, 0x00]);
    t += 2000;
    expect(status()).toMatchObject({ grams: 0, settled: true });
    expect(JSON.parse(String.fromCharCode(...talk(fs, '/dev/ttyACM0', 0xf6, [1]).slice(2))).scale).toBe('hx711');
  });
});
