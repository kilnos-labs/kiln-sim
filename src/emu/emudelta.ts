// The emulated FLSun T1 for the page: what the 3D view reads, from the
// kiln-flsun-t1 board. The board moves the carriages and the extruder by
// the step pulses (through its TMC5160 models) and publishes their
// positions (mm) in the bridge; the nozzle is where they put it.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { Status } from '../sim/moonraker';
import type { PrinterProfile } from '../sim/profiles';
import { effector } from '../sim/delta';

type Vec4 = [number, number, number, number];
type Vec3 = [number, number, number];
// a line is laid when the filament has advanced and the nozzle moved this far
const LAY_MIN_E_MM = 0.002, LAY_MIN_XY_MM = 0.25;
type EmuDeposit = { from: Vec3; to: Vec3; move: { printTime: number; endTime: number; positionAt: () => { pos: Vec4 } } };

/** What EmulatedDelta reads of the board (KilnBoard) */
interface DeltaBoard {
  motorAngles(n: number): number[];
  parkTime(): number;
  readEvents(): number[][];
}

export class EmulatedDelta {
  profile: PrinterProfile;
  time = 0;
  deposits: EmuDeposit[] = [];
  // the carriages' heights (mm, A B C) and the filament pushed (mm)
  carriages: Vec3 = [0, 0, 0];
  filament = 0;
  fanSpeed = 0;
  activeTool = -1;
  bed = { temperature: 0, target: 0 };
  extruder = { temperature: 0, target: 0 };
  private pos: Vec4 = [0, 0, 0, 0];
  private layFrom: Vec4 | null = null;
  private layE = 0;
  private prev = { t: 0, pos: [0, 0, 0, 0] as Vec4 };
  private vel = { v: 0, dir: [1, 0, 0, 0] as Vec4 };

  constructor(profile: PrinterProfile) {
    this.profile = profile;
  }

  /** Read the board: its positions and clock (its events are drained: klippy
   * reports the temperatures) */
  poll(board: DeltaBoard, eboard?: DeltaBoard): void {
    board.readEvents();
    const [a, b, c, e] = board.motorAngles(4);
    if (!a && !b && !c) return; // not published yet
    this.carriages = [a, b, c];
    this.time = Math.max(this.time, board.parkTime() / 1e9);
    if (this.profile.kinematics === 'corexy') {
      // the AD5X: the main board publishes the head's x, y and the bed's
      // z (mm), the toolhead board the filament pushed
      if (eboard) {
        eboard.readEvents();
        this.filament = eboard.motorAngles(1)[0];
      }
      this.pos = [a, b, c, 0];
    } else {
      this.filament = e;
      const p = effector(this.profile.delta!, this.carriages);
      if (p) this.pos = [p[0], p[1], p[2], 0];
    }
    this.lay();
    const dt = this.time - this.prev.t;
    if (dt >= 0.02) {
      const d = this.pos.map((v, i) => v - this.prev.pos[i]) as Vec4;
      const len = Math.hypot(d[0], d[1], d[2]);
      this.vel = { v: len / dt, dir: len > 1e-9 ? (d.map((v) => v / len) as Vec4) : [1, 0, 0, 0] };
      this.prev = { t: this.time, pos: [...this.pos] };
    }
  }

  // Lines where filament went in while the nozzle moved
  private lay(): void {
    const pos = this.pos;
    if (!this.layFrom) {
      this.layFrom = [...pos];
      this.layE = this.filament;
      return;
    }
    const de = this.filament - this.layE;
    const dxy = Math.hypot(pos[0] - this.layFrom[0], pos[1] - this.layFrom[1]);
    if (dxy < LAY_MIN_XY_MM && Math.abs(pos[2] - this.layFrom[2]) < 0.05) return;
    if (de > LAY_MIN_E_MM) {
      const to: Vec4 = [...pos];
      const t = this.time;
      this.deposits.push({
        from: [this.layFrom[0], this.layFrom[1], this.layFrom[2]],
        to: [to[0], to[1], to[2]],
        move: { printTime: t, endTime: t, positionAt: () => ({ pos: to }) },
      });
    }
    this.layFrom = [...pos];
    this.layE = this.filament;
  }

  /** Klippy's objects (temperatures for the view) */
  applyStatus(st: Status): void {
    const temp = (o?: Record<string, unknown>) => Number(o?.temperature ?? 0);
    if (st.heater_bed) this.bed.temperature = temp(st.heater_bed);
    if (st.extruder) this.extruder.temperature = temp(st.extruder);
    if (st.fan) this.fanSpeed = Number(st.fan.speed ?? 0);
  }

  livePosition(): Vec4 {
    return this.pos;
  }

  liveVelocity(): { v: number; dir: Vec4 } {
    return this.vel;
  }
}
