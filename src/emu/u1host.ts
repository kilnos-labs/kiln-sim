// The Snapmaker U1's world (u1world.js) with its SoC and what a hand does
// to it, for both workers: klippy's lava_io (the boards' supplies,
// py/u1/pyodide/kiln_bundle.py), the tags its RFID readers find
// (py/u1/host/spidev.py), and the Peripherals card's changes.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { U1Tag } from '../peripherals';
import type { U1World } from './u1world.js';

/** The card's state when the printer starts (peripherals.ts u1Setup) */
export interface U1Setup { hat: boolean; plate: boolean; lanes: string[]; tags: (U1Tag | null)[] }
/** A change by hand: the top cover, the build plate, a lane's spool ('in', 'loaded', 'out', 'end'), a spool's tag */
export type U1Change =
  | { hat: boolean } | { plate: boolean } | { lane: number; state: string } | { lane: number; tag: U1Tag | null }
  | { setup: U1Setup };

export class U1Host {
  private world: U1World | null = null;
  /** what came before the world was up */
  private later: U1Change[] = [];
  /** the world is one a power cut left: its lanes are as they were */
  private kept = false;
  // one per lane = RFID channel = extruder. A tag laid again gets a new id:
  // the chips' model takes it for a new card
  private tags: (U1Tag | null)[] = [null, null, null, null];
  private tagSeq = 0;

  /** Where klippy finds the SoC's side */
  constructor() {
    Object.assign(globalThis, {
      kilnU1LavaIo: (name: string, value: string) => this.world?.lavaIo(String(name), String(value)),
      kilnU1Rfid: {
        tag: (ch: number) => this.tags[ch] ?? undefined, // undefined: None in Python
        write: (ch: number, block: number, bytes: ArrayLike<number>) => {
          const t = this.tags[ch];
          if (t) t.memory.set(Array.from(bytes), (t.kind === 'm1' ? 16 : 4) * block);
        },
      },
    });
  }

  attach(world: U1World, kept = false): void {
    this.world = world;
    this.kept = kept;
    for (const c of this.later.splice(0)) this.set(c);
  }

  set(c: U1Change): void {
    if (!this.world) {
      this.later.push(c);
    } else if ('tag' in c) {
      const { tag } = c;
      this.tags[c.lane] = tag ? { ...tag, id: `${tag.id}#${++this.tagSeq}`, memory: Uint8Array.from(tag.memory) } : null;
    } else if ('setup' in c) {
      const { hat, plate, lanes, tags } = c.setup;
      this.world.set({ hat, plate });
      tags.forEach((tag, lane) => this.set({ lane, tag }));
      // (a printer's lanes start loaded)
      if (!this.kept) lanes.forEach((state, lane) => { if (state !== 'loaded') this.world!.set({ lane, state }); });
    } else {
      this.world.set(c);
    }
  }
}
