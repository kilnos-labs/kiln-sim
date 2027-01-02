// What tells one simulated printer from another where a program asks:
// Moonraker's machine and kiln_os answers (moonshim.ts), the spools
// (spoolman.ts), the host HelixScreen reads (src/helix/)
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

export type KlipperPrinter = 'creator5pro' | 'ad5x' | 'm1d' | 'flsunt1' | 'flsunv400' | 'u1';

export interface SimDevice {
  /** Kiln's device id and codename (device.toml) */
  id: string;
  codename: string;
  name: string;
  model: string;
  /** /proc/device-tree/compatible, NUL-separated */
  compatible: string;
  /** Its processor, as Moonraker has it */
  cpu: { desc: string; processor: string; bits: string; count: number; memory: number };
  /** Its host's system: Kiln OS, or its maker's */
  os: { name: string; id: string; version: string; codename: string; like: string };
  /** printer_data on its disk */
  data: string;
  /** Where the spools hang, as Spoolman's locations */
  spools: string[];
  /** The middle of the bed, mm */
  center: [number, number];
}

const X2600 = { desc: 'Ingenic X2600 (simulated)', processor: 'mips', bits: '32bit', count: 2, memory: 1048576 };
const KILN_OS = { name: 'Kiln OS (simulated)', id: 'kiln', version: '1.3', codename: '', like: 'buildroot' };
const KILN_DATA = '/home/klipper/printer_data';

export const DEVICES: Record<KlipperPrinter, SimDevice> = {
  creator5pro: {
    id: 'creator5', codename: 'Creator5', name: 'Flashforge Creator 5 Pro', model: 'Creator 5 Pro',
    compatible: 'flashforge,creator5\0ingenic,x2600\0', cpu: X2600, os: KILN_OS, data: KILN_DATA,
    spools: ['Creator 5 T0', 'Creator 5 T1', 'Creator 5 T2', 'Creator 5 T3'],
    center: [130, 130],
  },
  ad5x: {
    id: 'ad5x', codename: 'AD5X', name: 'Flashforge AD5X', model: 'AD5X',
    compatible: 'flashforge,ad5x\0ingenic,x2600\0', cpu: X2600, os: KILN_OS, data: KILN_DATA,
    spools: ['AD5X slot 1', 'AD5X slot 2', 'AD5X slot 3', 'AD5X slot 4'],
    center: [110, 110],
  },
  m1d: {
    id: 'm1d', codename: 'M1D', name: 'Sovol M1D', model: 'M1D',
    compatible: 'allwinner,t507\0arm,sun50iw9p1\0',
    cpu: { desc: 'Allwinner T507 (simulated)', processor: 'aarch64', bits: '64bit', count: 4, memory: 994304 },
    os: { name: 'Debian GNU/Linux (simulated)', id: 'debian', version: '11', codename: 'bullseye', like: '' },
    data: '/home/sovol/printer_data',
    spools: ['M1D T0', 'M1D T1', 'M1D T2', 'M1D T3', 'M1D T4', 'M1D T5', 'M1D T6'],
    center: [170, 150],
  },
  // (their hosts' chips as server/limits.py has them; `compatible` is what
  // only HelixScreen reads, and they have no build of it here: made up)
  flsunt1: {
    id: 'flsunt1', codename: 'FLSunT1Pro', name: 'FLSun T1', model: 'T1',
    compatible: 'flsun,t1\0', cpu: { desc: 'Rockchip RV1109 (simulated)', processor: 'armv7l', bits: '32bit', count: 2, memory: 1048576 }, os: KILN_OS, data: KILN_DATA,
    spools: ['FLSun T1'],
    center: [0, 0],
  },
  flsunv400: {
    id: 'flsunv400', codename: 'flsun-v400', name: 'FLSun V400', model: 'V400',
    compatible: 'flsun,v400\0', cpu: { desc: 'Cortex-A7 (simulated)', processor: 'armv7l', bits: '32bit', count: 4, memory: 1048576 }, os: KILN_OS, data: KILN_DATA,
    spools: ['FLSun V400'],
    center: [0, 0],
  },
  // (`compatible` made up too, for the same reason)
  u1: {
    id: 'u1', codename: 'lava', name: 'Snapmaker U1', model: 'U1',
    compatible: 'snapmaker,u1\0rockchip,rk3562\0',
    cpu: { desc: 'Rockchip RK3562 (simulated)', processor: 'aarch64', bits: '64bit', count: 4, memory: 1048576 },
    os: { name: 'Snapmaker U1 (simulated)', id: 'buildroot', version: '2.1.0', codename: '', like: '' },
    data: '/home/lava/printer_data',
    spools: ['U1 T0', 'U1 T1', 'U1 T2', 'U1 T3'],
    center: [135, 135],
  },
};
