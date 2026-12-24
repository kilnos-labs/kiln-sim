// A delta's kinematics (src/sim/delta.ts): the carriages' heights for a
// nozzle position and back, Klipper's home position, and what the
// kiln-flsun-t1 machine logs after G28 (the carriages at the endstops,
// the nozzle at X0 Y0 Z332).
//
// This file may be distributed under the terms of the GNU GPLv3 license.
import { describe, expect, it } from 'vitest';
import { carriages, effector } from '../src/sim/delta';
import { FLSUN_T1 } from '../src/sim/profiles';

const g = FLSUN_T1.delta!;

describe('delta kinematics', () => {
  it('puts the nozzle at position_endstop with the carriages at the top', () => {
    const top = g.endstopZ + Math.sqrt(g.arm ** 2 - g.radius ** 2);
    const h = carriages(g, [0, 0, g.endstopZ]);
    for (const v of h) expect(v).toBeCloseTo(top, 6);
    const p = effector(g, [top, top, top])!;
    expect(p[0]).toBeCloseTo(0, 6);
    expect(p[1]).toBeCloseTo(0, 6);
    expect(p[2]).toBeCloseTo(g.endstopZ, 6);
  });

  it('goes there and back across the bed', () => {
    for (const q of [[0, 0, 0.2], [60, 40, 5], [-80, -50, 20], [120, -30, 100], [0, 133, 1]]) {
      const p = effector(g, carriages(g, q))!;
      for (let i = 0; i < 3; i++) expect(p[i]).toBeCloseTo(q[i], 6);
    }
  });

  it('matches the emulated board after a move to X-80 Y-50 Z20', () => {
    // kiln-flsun-t1's log: "at a 346.0541 b 263.2729 c 258.5198 (effector -80.0020 -49.9943 20.0061)"
    const p = effector(g, [346.0541, 263.2729, 258.5198])!;
    expect(p[0]).toBeCloseTo(-80.002, 3);
    expect(p[1]).toBeCloseTo(-49.9943, 3);
    expect(p[2]).toBeCloseTo(20.0061, 3);
  });

  it('finds no nozzle where the arms cannot reach', () => {
    expect(effector(g, [400, 400, 400])).not.toBeNull();
    expect(effector(g, [0, 0, 1000])).toBeNull();
  });
});
