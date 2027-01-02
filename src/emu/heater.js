// SPDX-License-Identifier: GPL-3.0-or-later
// A heater, its block and its thermistor in time, for the printers' worlds
// (m1dworld.js, u1world.js).
//
// This file may be distributed under the terms of the GNU GPLv3 license.

const STEP_S = 0.05;

/**
 * Bring a heater up to `to` (s), as it was switched until then: `watts` go
 * into the block (`block` J/K), which warms the thermistor's side (`side`
 * J/K) through `g` and loses `loss` to the `room` (W/K); that side loses
 * `wall`.
 * @param {{ watts: number, block: number, side: number, g: number, loss: number, wall?: number,
 *   on: number | boolean, t: number, core: number, temp: number }} h  core, temp: the block, the thermistor (C)
 */
export function heat(h, to, room) {
  let dt = to - h.t;
  if (dt <= 0) return;
  h.t = to;
  const n = Math.max(1, Math.ceil(dt / STEP_S));
  dt /= n;
  for (let i = 0; i < n; i++) {
    const flow = h.g * (h.core - h.temp);
    h.core += (dt * ((h.on ? h.watts : 0) - flow - h.loss * (h.core - room))) / h.block;
    h.temp += (dt * (flow - (h.wall ?? 0) * (h.temp - room))) / h.side;
  }
}
