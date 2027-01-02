// SPDX-License-Identifier: GPL-3.0-or-later
// The Snapmaker U1 from boot to a print: homing, the heads taken from their
// docks and put back, the calibration hole under the plate, a lane unloaded
// and loaded again, a print on two heads. npm run test:u1 runs the parts
// side by side, a printer each; node ... mcu/test/u1.mjs <part> one of them.
// --qemu: on the emulated boards (u1qemuprinter.mjs), one part after another.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startPrinter } from './u1printer.mjs';
import { startQemuPrinter } from './u1qemuprinter.mjs';

const near = (a, b, by, what) => assert.ok(Math.abs(a - b) <= by, `${what}: ${a}, expected ${b} +/- ${by}`);

const PARTS = {
  /** The heads, and a restart */
  async heads({ p, run }) {
    near(p.world.position()[2], 10, 1, 'the bed under the nozzle after homing');
    assert.equal(p.world.heldTool(), 0);
    for (const tool of [1, 2, 3, 0, 3]) {
      await run(`T${tool}`);
      assert.equal(p.world.heldTool(), tool, `T${tool} on the carriage`);
      assert.deepEqual(p.world.docks.map((d) => d.carried), [0, 1, 2, 3].map((n) => n === tool), 'the docks');
    }
    await run('G1 X100 Y100 Z5 F12000');
    const out = await run('PROBE');
    near(+/Result is z=(\S+)/.exec(out.join('\n'))[1], -0.05, 0.02, 'the plate');
    await run('FIRMWARE_RESTART');
    await p.wait(20);
    assert.equal(p.world.heldTool(), 3, 'the head stays on through a restart');
  },

  /** With the plate off the heads find the hole in the bed; with it on, none */
  async hole({ p, run }) {
    const refused = await p.gcode('XYZ_OFFSET_CALIBRATE');
    assert.match(refused.at(-1), /^!! /, 'no hole through the plate');
    await p.wait(2);
    p.world.set({ plate: false });
    await run('G28');
    const out = (await run('XYZ_OFFSET_CALIBRATE')).join('\n');
    const [, x, y, z] = /Got center: (\S+), (\S+), (\S+)/.exec(out);
    near(+x, 13.2, 0.05, 'its middle, X'); // (the carriage is 0.2 mm left of klippy's X 0)
    near(+y, 234.5, 0.05, 'its middle, Y');
    near(+z, -2.09, 0.05, 'its floor, under the plate\'s place');
  },

  /** The feeder and the head's own motor, out and back in */
  async lane({ p, run }) {
    await run('T1');
    assert.equal(p.world.lanes[1], true, 'loaded at power on');
    await run('AUTO_FEEDING EXTRUDER=1 UNLOAD=1');
    // (the macro only draws it out of the melt: the rest is pulled out by hand)
    const { tip } = p.world.strands[1];
    assert.ok(tip < 1060, `drawn back from the nozzle: ${tip} mm in`);
    p.world.set({ lane: 1, state: 'out' });
    await p.wait(3);
    assert.equal(p.world.lanes[1], false, 'out of the head');
    p.world.set({ lane: 1, state: 'in' });
    await p.wait(3);
    await run('AUTO_FEEDING EXTRUDER=1 LOAD=1');
    assert.equal(p.world.lanes[1], true, 'at the head again');
    near(p.world.strands[1].tip, 1055, 5, 'and in the hotend'); // (drawn back a little at the end)
    near(p.world.temps()[2], 250, 20, 'its hotend');
  },

  /** A file printed on two heads, the top cover's fans on */
  async print({ p, run }) {
    p.world.set({ hat: true });
    await p.wait(3);
    await run('SET_PURIFIER FAN=exhaust SPEED=255');
    await p.wait(5);
    near(p.world.fans[0], 4200, 400, 'the exhaust fan');
    await run('SET_PURIFIER FAN=exhaust SPEED=0');
    let gcode = 'M104 T1 S200\nM109 T0 S200\nG90\nM83\n';
    for (const [tool, x] of [[0, 100], [1, 140]]) {
      gcode += `T${tool}\nM109 T${tool} S200\nG1 X${x} Y100 Z0.3 F9000\n`;
      for (let i = 0; i < 10; i++) gcode += `G1 X${x + 20} E1 F3000\nG1 Y${101 + i} F3000\nG1 X${x} E1 F3000\n`;
    }
    p.py.FS.writeFile(`${p.gcodes}/two.gcode`, gcode + 'M400\n');
    await run('SDCARD_PRINT_FILE FILENAME=two.gcode');
    const state = () => p.look("printer.lookup_object('print_stats').get_status(printer.get_reactor().monotonic())['state']");
    for (const end = p.now() + 300; state() !== 'complete'; await p.wait(1)) {
      assert.ok(p.now() < end && !['error', 'paused', 'cancelled'].includes(state()), `the print: ${state()}`);
    }
    assert.equal(p.world.heldTool(), 1, 'the second head at the end');
    const trail = p.world.takePath().filter((s) => s[3] < 1);
    for (const x of [100, 120, 140, 160]) {
      assert.ok(trail.some((s) => Math.hypot(s[1] - x, s[2] - 101) < 0.5), `the print's corner at X${x}`);
    }
  },
};

const args = process.argv.slice(2), qemu = args.includes('--qemu'), part = args.find((a) => a in PARTS);
if (!part) {
  const run = (name) => new Promise((done) => {
    const c = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), name, ...args]);
    let text = '';
    c.stdout.on('data', (d) => { text += d; });
    c.stderr.on('data', (d) => { text += d; });
    c.on('exit', (code) => { console.log(text.trimEnd().replace(/^/gm, `${name}: `)); done(code); });
  });
  const codes = [];
  if (qemu) for (const name of Object.keys(PARTS)) codes.push(await run(name)); // (five boards take the whole computer)
  else codes.push(...await Promise.all(Object.keys(PARTS).map(run)));
  process.exit(codes.some((c) => c !== 0) ? 1 : 0);
}

// (Node would print all of Pyodide with an uncaught error)
process.on('uncaughtException', (e) => { console.error(e.message); process.exit(1); });
const t0 = Date.now(), last = [];
const p = await (qemu ? startQemuPrinter : startPrinter)({ onResponse: (s) => { last.push(s); last.splice(0, last.length - 15); } });
async function run(line) {
  const t = p.now(), out = await p.gcode(line);
  assert.ok(!out.at(-1).startsWith('!!'), `${line}: ${out.at(-1)}`);
  console.log(`ok  ${line} (${(p.now() - t).toFixed(1)} s)`);
  return out;
}
await run('G28');
await PARTS[part]({ p, run }).catch((e) => { console.error(last.join('\n')); throw e; });
console.log(`all ok: ${p.now().toFixed(0)} s of the printer's in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
process.exit(0);
