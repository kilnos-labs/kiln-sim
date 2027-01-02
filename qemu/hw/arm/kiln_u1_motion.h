/*
 * Kiln simulator: the Snapmaker U1's motors on the main board, a CoreXY
 * head and the bed. One file for both kinds of boards: the emulated one
 * (kiln_u1.c) and Klipper's own code in WebAssembly (mcu/board/sim_u1.c,
 * where mcu/build.sh copies it). What is around the motors (docks,
 * feeders, heaters, the coils' gap) is src/emu/u1world.js.
 *
 * Positions are kept as Klipper counts them: stepper_x is the motor
 * Klipper calls A (x + y), stepper_y is B (x - y), Z is the bed's distance
 * in mm. The head can't pass the frame's walls, nor the bed its bottom or
 * the nozzle. A step past one stretches the belt (it still counts, up to
 * U1_COMPLIANCE) and that motor's driver senses the stall, as sensorless
 * homing uses it; a step past that slips (the belt skips, the motor stays
 * put). Without the stretch every touch of a wall lost the steps klippy
 * takes to stop, each next touch triggered that much later, and
 * Snapmaker's homing (three touches within 0.01 mm) never passed. Motor A
 * alone moves the head along x = y, B alone along x = -y (Snapmaker's
 * homing_precise_corexy runs each motor alone into the corner), both
 * together along an axis. The stall has to be here, on the board: a host
 * that looks every 2 ms would tell it too late for that homing.
 *
 * This file may be distributed under the terms of the GNU GPL v2 or later.
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#ifndef KILN_U1_MOTION_H
#define KILN_U1_MOTION_H

#define U1_X_MIN 0.0
#define U1_X_MAX 274.0          /* position_max 271 */
#define U1_Y_MIN 0.0
#define U1_Y_MAX 338.0          /* position_max 335 */
#define U1_Z_BOTTOM 275.0
#define U1_Z_PRESS 1.0          /* mm the bed gives under the nozzle */
#define U1_WALL_EPS 1e-6
#define U1_COMPLIANCE 0.5       /* mm the belt (or the bed's frame) gives */

enum { U1_A, U1_B, U1_Z, U1_MOTORS };

/* Power on: the head mid-bed, the bed 75 mm above its bottom */
static double u1_pos[U1_MOTORS] = { 295.0, -25.0, U1_Z_BOTTOM - 75.0 };
static unsigned char u1_stalled[U1_MOTORS];
/* Z where the nozzle meets what is under it: 0, the build plate's top, or
 * lower with the plate taken off (the host says) */
static double u1_bed_top;

static inline double u1_x(void) { return (u1_pos[U1_A] + u1_pos[U1_B]) / 2; }
static inline double u1_y(void) { return (u1_pos[U1_A] - u1_pos[U1_B]) / 2; }

/* mm a motor turn (Z: through 3:1), 200 full steps each */
static inline double u1_step_mm(int m, unsigned microsteps)
{
    return (m == U1_Z ? 8.0 / 3.0 : 40.0) / (200.0 * microsteps);
}

/* Whether a motor may be at `pos`: inside the walls, or `give` (mm) past */
static inline int u1_allowed(int m, double pos, double give)
{
    double e = U1_WALL_EPS + give;
    if (m == U1_Z) {
        return pos <= U1_Z_BOTTOM + e && pos >= u1_bed_top - U1_Z_PRESS - e;
    }
    double a = m == U1_A ? pos : u1_pos[U1_A];
    double b = m == U1_B ? pos : u1_pos[U1_B];
    double x = (a + b) / 2, y = (a - b) / 2;
    return x >= U1_X_MIN - e && x <= U1_X_MAX + e
        && y >= U1_Y_MIN - e && y <= U1_Y_MAX + e;
}

/* One step of motor m by mm (signed); false: the belt skipped */
static inline int u1_step(int m, double mm)
{
    double to = u1_pos[m] + mm;
    u1_stalled[m] = !u1_allowed(m, to, 0.0);
    if (!u1_allowed(m, to, U1_COMPLIANCE)) {
        return 0;
    }
    u1_pos[m] = to;
    return 1;
}

#endif
