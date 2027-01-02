// SPDX-License-Identifier: GPL-3.0-or-later
// A Snapmaker U1 board on QEMU (qemu/hw/arm/kiln_u1.c, KilnBoard) with what
// u1world.js asks of a WasmBoard: the same world is around both.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

// IN_VALUE: the machine's own inputs (host_value())
const IV_COIL = [0, 0], IV_BED_TOP = [3, 1];

export class U1QemuBoard {
  /** @param {import('./kilnboard.js').KilnBoard} board */
  constructor(board) {
    this.board = board;
  }
  parkTime() { return this.board.parkTime(); }
  readEvents() { return this.board.readEvents(); }
  setInput(port, pin, on) { return this.board.setInput(port, pin, on); }
  setAnalog(port, pin, level) { return this.board.setAnalog(port, pin, level); }
  power(on) { return this.board.power(on); }
  setCoil(hz) { return this.board.setValue(...IV_COIL, Math.round(hz * 100)); }
  setBedTop(z) { return this.board.setValue(...IV_BED_TOP, Math.round(z * 1000)); }

  /** The main board's A, B and Z (it reports the head's x and y), a toolhead's filament (n = 1), mm */
  axes(n) {
    const [x, y, z] = this.board.motorAngles(n);
    return n === 1 ? [x] : [x + y, x - y, z];
  }
  /** (the machine keeps them itself, over its resets and its supply) */
  setAxes() {}
}
