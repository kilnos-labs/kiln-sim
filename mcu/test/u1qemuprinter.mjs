// SPDX-License-Identifier: GPL-3.0-or-later
// The Snapmaker U1 in Node with its firmware files on five emulated boards
// (QEMU in wasm): u1printer.mjs's printer, on public/fw/u1-*.bin and
// public/klippy/u1.zip (py/u1/stage_u1.sh) and public/qemu/ (qemu/wasm/build.sh)

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { KilnBoard, LOCKSTEP } from '../../src/emu/kilnboard.js';
import { U1QemuBoard } from '../../src/emu/u1qemu.js';
import { SIM, startPrinter } from './u1printer.mjs';

async function boards(log) {
  const qemu = path.join(SIM, 'public/qemu/qemu-system-arm.js');
  const factory = (await import(pathToFileURL(qemu).href)).default;
  const wasm = await WebAssembly.compile(fs.readFileSync(qemu.replace(/\.js$/, '.wasm')));
  const made = [];
  for (const name of ['main', 'e0', 'e1', 'e2', 'e3']) {
    const kind = name === 'main' ? 'main' : 'head';
    made.push(await KilnBoard.boot({
      factory, name, machine: `kiln-u1-${kind}`, flags: LOCKSTEP,
      firmware: fs.readFileSync(path.join(SIM, `public/fw/u1-${kind}.bin`)),
      instantiate: async (imports) => ({ module: wasm, instance: await WebAssembly.instantiate(wasm, imports) }),
      log: (s) => log(`[${name}] ${s}`),
    }));
  }
  return made;
}

export const startQemuPrinter = (o = {}) => startPrinter({
  makeBoards: boards, wrap: (b) => new U1QemuBoard(b), zip: path.join(SIM, 'public/klippy/u1.zip'),
  config: '/config/u1/printer.cfg', gcodes: '/gcodes', ...o,
});
