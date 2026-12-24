// A linear delta's kinematics, as Klipper's (klippy/kinematics/delta.py):
// a carriage's height is its stepper's position, and with all three
// carriages at height h the nozzle (over the center) is at
// h - sqrt(arm^2 - radius^2).
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { DeltaGeometry } from './profiles';

type Vec3 = [number, number, number];

/** The towers' positions (x, y) on the delta radius */
export function towers(g: DeltaGeometry): [number, number][] {
  return g.angles.map((a) => {
    const r = (a * Math.PI) / 180;
    return [Math.cos(r) * g.radius, Math.sin(r) * g.radius] as [number, number];
  });
}

/** The carriages' heights that put the nozzle at p */
export function carriages(g: DeltaGeometry, p: ArrayLike<number>): Vec3 {
  return towers(g).map(([tx, ty]) => {
    const dx = tx - p[0], dy = ty - p[1];
    return p[2] + Math.sqrt(Math.max(0, g.arm * g.arm - dx * dx - dy * dy));
  }) as Vec3;
}

/** The nozzle from the carriages' heights: where the three arm spheres meet,
 * the lower point (Klipper's mathutil.trilateration); null if out of reach */
export function effector(g: DeltaGeometry, h: ArrayLike<number>): Vec3 | null {
  const t = towers(g);
  const p = t.map(([x, y], i) => [x, y, h[i]]);
  const sub = (a: number[], b: number[]) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const s21 = sub(p[1], p[0]), s31 = sub(p[2], p[0]);
  const d = Math.sqrt(dot(s21, s21));
  const ex = s21.map((v) => v / d);
  const i = dot(ex, s31);
  const eyRaw = s31.map((v, k) => v - i * ex[k]);
  const ny = Math.sqrt(dot(eyRaw, eyRaw));
  const ey = eyRaw.map((v) => v / ny);
  const ez = [ex[1] * ey[2] - ex[2] * ey[1], ex[2] * ey[0] - ex[0] * ey[2], ex[0] * ey[1] - ex[1] * ey[0]];
  const j = dot(ey, s31);
  const x = d / 2; // equal arms
  const y = (i * i + j * j) / (2 * j) - (i * x) / j;
  const z2 = g.arm * g.arm - x * x - y * y;
  if (z2 < 0) return null;
  const z = ez[2] > 0 ? -Math.sqrt(z2) : Math.sqrt(z2); // the effector hangs below
  return [0, 1, 2].map((k) => p[0][k] + x * ex[k] + y * ey[k] + z * ez[k]) as Vec3;
}
