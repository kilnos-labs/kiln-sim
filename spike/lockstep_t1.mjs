// SPDX-License-Identifier: GPL-3.0-or-later
// An FLSun delta in Node: its mainboard (kiln-flsun-t1 or kiln-flsun-v400:
// the STM32F103, its TMC5160s or TMC2209s, the delta's carriages, endstops
// and probe) on QEMU (wasm), klippy (Pyodide) in lockstep with it.
// usage: node --experimental-wasm-jspi spike/lockstep_t1.mjs <qemu-system-arm.js> <flash image> [wall s]
//   <flash image>: qemu/flsun_t1_image.sh's, from a T1 klipper.bin (the V400
//   runs the same image)
//   MACHINE: kiln-flsun-t1 (default) or kiln-flsun-v400
//   GCODE='G28|PROBE|...' is sent once klippy is ready
//   CONFIG: the klippy config (default /config/t1-stage-b.cfg, or
//   /config/v400-stage-b.cfg on the V400)
import fs from 'node:fs';
import path from 'node:path';
import { loadPyodide } from 'pyodide';
import { KilnBoard, LOCKSTEP } from '../src/emu/kilnboard.js';
import { setupKlippyHost } from '../src/emu/klippyhost.js';

const [js, image, secs = '120'] = process.argv.slice(2);
const SIM = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const t0 = performance.now();
const wall = () => ((performance.now() - t0) / 1000).toFixed(1);
const factory = (await import(path.resolve(js))).default;
const wasm = fs.readFileSync(path.resolve(js).replace(/\.js$/, '.wasm'));
const MACHINE = process.env.MACHINE ?? 'kiln-flsun-t1';
const NAME = MACHINE.replace(/^kiln-flsun-/, '');
const board = await KilnBoard.boot({
  factory, machine: MACHINE, firmware: fs.readFileSync(image), flags: LOCKSTEP,
  instantiate: (imports) => WebAssembly.instantiate(wasm, imports),
  // the machine's log: the switches, the drivers' settings, the positions
  log: (s) => s && !/NVIC|first (read|write) in peripheral/.test(s)
    && console.log(`[${wall()}] [${NAME}]`, s.replace(/^kiln-\w+: /, '')),
});
console.log(`[${wall()}] board up`);

const py = await loadPyodide({ stdout: (s) => !s.startsWith('Stats') && console.log('[klippy]', s) });
await py.loadPackage(['cffi', 'jinja2']);
py.unpackArchive(new Uint8Array(fs.readFileSync(path.join(SIM, 'public/klippy/klippy.zip'))), 'zip', { extractDir: '/' });
const GCODE = (process.env.GCODE ?? 'G28|GET_POSITION').split('|').filter(Boolean);
let sent = false;
const host = await setupKlippyHost({
  py, files: {},
  boards: [{ board, path: '/dev/kiln' }],
  onResponse: (s) => {
    console.log(`[${wall()}] [gcode]`, s);
    if (!sent && s.includes('Klipper state: Ready')) {
      sent = true;
      for (const g of GCODE) { console.log(`[${wall()}] sending ${g}`); host.gcode(g); }
    }
  },
});
setTimeout(() => { console.log(`[${wall()}] stopping at ${(board.parkTime() / 1e9).toFixed(2)} s printer time`); process.exit(0); }, +secs * 1000);
host.run(process.env.CONFIG ?? `/config/${NAME}-stage-b.cfg`).then((r) => console.log('klippy exited', r), (e) => console.log('klippy failed', e));
