// The printer's power (the top bar's power button): pulling the plug stops
// the printer dead, the firmware and klippy with no shutdown, as a power cut
// does. What its disk held at that moment (disk.ts) waits here, in the
// browser, until the power comes back: the printer then boots on it, so
// Kiln's power-loss recovery finds its checkpoint. Off stays off across a
// reload, as an unplugged printer would.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { DiskFiles } from './emu/disk';

const DB = 'kiln-sim';
const STORE = 'disk';
const offKey = (printer: string) => `kiln-sim.power-off.${printer}`;

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const req = run(db.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

/** Is this printer (engine and printer: the page's key for it) unplugged? */
export function isOff(printer: string): boolean {
  return localStorage.getItem(offKey(printer)) !== null;
}

/** The plug pulled: keep the disk as it was, and mark the printer off */
export async function pullPlug(printer: string, disk: DiskFiles): Promise<void> {
  await tx('readwrite', (s) => s.put(disk, printer));
  localStorage.setItem(offKey(printer), new Date().toISOString());
}

/** When the plug was pulled (ISO time), or null */
export function offSince(printer: string): string | null {
  return localStorage.getItem(offKey(printer));
}

/** The power back: the printer boots on the disk it had (takeDisk) */
export function plugIn(printer: string): void {
  localStorage.removeItem(offKey(printer));
}

/**
 * The disk the plug left, once (a reload after that is a fresh printer,
 * as the page always was); undefined when there is none
 */
export async function takeDisk(printer: string): Promise<DiskFiles | undefined> {
  if (isOff(printer)) return undefined;
  try {
    const disk = await tx<DiskFiles | undefined>('readonly', (s) => s.get(printer));
    if (disk) await tx('readwrite', (s) => s.delete(printer));
    return disk;
  } catch {
    return undefined; // no IndexedDB (a private window): a fresh printer
  }
}
