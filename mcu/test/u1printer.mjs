// SPDX-License-Identifier: GPL-3.0-or-later
// The Snapmaker U1 in Node: its five boards (src/u1/, two builds:
// py/u1/stage_u1_wasm.sh) under Snapmaker's klippy, in lockstep, with the
// printer around them (src/emu/u1world.js). As m1dprinter.mjs; needs
// --experimental-wasm-jspi. The same on the firmware itself: u1qemuprinter.mjs.

import fs from 'node:fs';
import path from 'node:path';
import { loadPyodide } from 'pyodide';
import { WasmBoard } from '../../src/emu/wasmboard.js';
import { setupKlippyHost } from '../../src/emu/klippyhost.js';
import { U1_HEAD_PATHS } from '../../src/emu/u1paths.js';
import { U1World } from '../../src/emu/u1world.js';

export const SIM = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const U1 = path.join(SIM, 'src/u1');
const DATA = '/home/lava/printer_data';

async function wasmBoards(log) {
  const build = async (b) => ({
    module: await WebAssembly.compile(fs.readFileSync(path.join(U1, `${b}.wasm`))),
    factory: (await import(path.join(U1, `${b}.mjs`))).default,
    dict: JSON.parse(fs.readFileSync(path.join(U1, `${b}.dict`))),
  });
  const [main, head] = await Promise.all(['u1-main', 'u1-head'].map(build));
  return Promise.all([main, head, head, head, head].map((b, i) => {
    const name = i ? `e${i - 1}` : 'main';
    return WasmBoard.create({ ...b, name, log: (s) => log(`[${name}] ${s}`) });
  }));
}

/**
 * Boot the printer; resolves once klippy is Ready.
 * @param {object} [o]
 * @param {(s: string) => void} [o.log]
 * @param {(s: string) => void} [o.onResponse]
 * @param {Record<string, string>} [o.files]  files to put in place before the start (path: text)
 * @param {(log: (s: string) => void) => Promise<any[]>} [o.makeBoards]  the boards: the main one, then the heads
 * @param {(board: any) => any} [o.wrap]  a board as u1world.js takes it
 * @param {string} [o.zip]  klippy and its config
 * @param {string} [o.config]  in it
 * @param {string} [o.gcodes]  where that has the G-code files
 */
export async function startPrinter({ log = () => {}, onResponse = () => {}, files = {}, makeBoards = wasmBoards, wrap = (b) => b, zip = path.join(U1, 'klippy.zip'),
  config = `${DATA}/config/printer.cfg`, gcodes = `${DATA}/gcodes` } = {}) {
  const [main, ...heads] = await makeBoards(log);
  const world = new U1World({ main: wrap(main), heads: heads.map(wrap) });
  globalThis.kilnU1LavaIo = (name, value) => world.lavaIo(String(name), String(value));
  globalThis.kilnU1Rfid = { tag: () => undefined, write: () => {} };
  const py = await loadPyodide({ stdout: (s) => !s.startsWith('Stats') && log(`[klippy] ${s}`), stderr: (s) => log(`[klippy!] ${s}`) });
  await py.loadPackage(['cffi', 'jinja2', 'numpy', 'cryptography']);
  py.unpackArchive(new Uint8Array(fs.readFileSync(zip)), 'zip', { extractDir: '/' });
  for (const [p, text] of Object.entries(files)) py.FS.writeFile(p, text);

  let ready, failed, pending = null, status = {};
  const isReady = new Promise((r, f) => { ready = r; failed = f; });
  const host = await setupKlippyHost({
    py, files: {}, world,
    boards: [{ board: main, path: '/dev/kiln' }, ...heads.map((board, i) => ({ board, path: U1_HEAD_PATHS[i] }))],
    onStatus: (s) => { status = s; },
    onResponse: (s) => {
      onResponse(s);
      if (s.includes('Klipper state: Ready')) ready();
      if (s.includes('Klipper state: Shutdown')) failed(new Error('klippy shut down'));
      if (!pending) return;
      pending.lines.push(s);
      if (s === 'ok' || s.startsWith('ok ') || s.startsWith('!!')) { const p = pending; pending = null; p.done(p.lines); }
    },
  });
  const now = () => main.parkTime() / 1e9;
  const until = (t) => new Promise((r) => { const i = setInterval(() => { if (now() >= t) { clearInterval(i); r(); } }, 5); });
  const printer = {
    host, world, main, heads, py, now,
    status: () => status,
    /** A Python expression on klippy's Printer, `printer` */
    look: (expr) => JSON.parse(py.runPython(`import json, sys
printer = sys.modules['klippy'].kiln_printer
json.dumps(${expr}, default=str)`)),
    wait: (s) => until(now() + s),
    /** One line; resolves with its responses, the last "ok" or "!! ..." */
    gcode: (line) => new Promise((done) => { pending = { lines: [], done }; host.gcode(line); }),
    gcodes,
    exited: host.run(config),
  };
  await isReady;
  await printer.wait(2);
  return printer;
}
