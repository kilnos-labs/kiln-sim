// The printer's disk across a power cut (the page's power button): the
// folders klippy writes and reads back after a boot, as a real printer's
// eMMC keeps them: its config and saved variables, the G-code files, Kiln's
// power-loss checkpoint (~/printer_data on the FLSun printers, the M1D and the U1).
//
// This file may be distributed under the terms of the GNU GPLv3 license.

export const DISK_DIRS = ['/home/klipper/printer_data', '/home/pyodide/printer_data', '/home/sovol/printer_data', '/home/lava/printer_data'];

// ... and what Kiln keeps about the V400's accelerometer board: the backup
// of FLSun's firmware (kiln-flsun-adxl) and "Keep stock" at its prompt, kept
// with the board's flash (src/adxlflash.ts)
export const ADXL_DIRS = ['/data/kiln-mcu-backup'];
export const ADXL_KEEP = '/home/klipper/printer_data/.kiln-adxl-keep';

export type DiskFiles = [string, Uint8Array][];

interface PyFS {
  analyzePath(p: string): { exists: boolean };
  readdir(p: string): string[];
  stat(p: string): { mode: number };
  isDir(mode: number): boolean;
  readFile(p: string): Uint8Array;
  mkdirTree(p: string): void;
  writeFile(p: string, d: Uint8Array | string): void;
}

/** Every file under the disk's folders, as it is now */
export function readDisk(fs: PyFS, dirs = DISK_DIRS): DiskFiles {
  const out: DiskFiles = [];
  const walk = (dir: string) => {
    for (const name of fs.readdir(dir)) {
      if (name === '.' || name === '..') continue;
      const p = `${dir}/${name}`;
      if (fs.isDir(fs.stat(p).mode)) walk(p);
      else out.push([p, fs.readFile(p)]);
    }
  };
  for (const d of dirs) if (fs.analyzePath(d).exists) walk(d);
  return out;
}

/** The files back where they were (over what the image has) */
export function writeDisk(fs: PyFS, files: DiskFiles): void {
  for (const [p, data] of files) {
    fs.mkdirTree(p.slice(0, p.lastIndexOf('/')) || '/');
    fs.writeFile(p, data);
  }
}
