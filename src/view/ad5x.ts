// The Flashforge AD5X, built procedurally from Flashforge's product photos
// and its published size (363 x 402 x 448 mm): an open black frame (four
// corner posts with rows of holes, a band round the top with the "AD5X"
// badge on the front, a base with the FLASHFORGE badge), closed at the
// back (vents, the power inlet low on the right) and on the right side,
// where the IFS hangs: four spools in two rows on their gray holders, the
// IFS's light gray box over them, a tube from the box down to each spool,
// and the bundle (four tubes and the toolhead's black cable) that arcs
// over the top to the head. The touchscreen stands on the top band, tilted
// back. Inside: a CoreXY gantry (two smooth rods along Y at the sides, the
// head on two rods along X, the motors at the back), the silver toolhead
// with its round fan and warning label, and the bed (an olive-gold PEI
// sheet on a light aluminum plate, its wide handle at the front) on three
// lifters (the owner's photos): a lead screw and a smooth rod in each front
// corner, and at the back, in a channel in the middle of the back wall, a
// lead screw between two rods; perforated grilles on the back wall's
// inside, right of the channel.
//
// Coordinates as scene.ts: printer X -> three x, printer Y -> three -z,
// printer Z -> three y (up). The head's origin is the nozzle's tip, at
// height NOZZLE_Y; the bed's top is at NOZZLE_Y - Z. Proportions follow
// the photos, not measurements; nothing here is used for collisions.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import type { PrinterProfile } from '../sim/profiles';
import { cableCurve, type Vec } from './cable';

// the frame (Flashforge: 363 wide, 402 deep, 448 high), centered on the bed
const W = 363, DEPTH = 402, H = 448;
const X0 = 110 - W / 2, X1 = X0 + W;
const Y0 = -96, Y1 = Y0 + DEPTH;
const POST = 26;          // the corner posts
const BASE_H = 62;        // the base's top (the floor inside)
const BAND = 38;          // the band round the top
const NOZZLE_Y = 312;     // the nozzle's height (Z 220 puts the bed just over the floor)
const RAIL = 62;          // the gantry's rods, over the nozzle
const RAIL_X = [X0 + POST + 10, X1 - POST - 10]; // the Y rods
// the bed's lifters: a screw in each front corner (X), one at the back's middle
const Z_FRONT = [-26, 246], Z_ROD_DX = 15, Z_FRONT_Y = 2, Z_BACK_Y = 266; // each front rod Z_ROD_DX outside its screw
// the IFS on the right side: spools 190 across, 66 wide, two rows
const SPOOL_R = 95, SPOOL_W = 66;
const SPOOL_IN = 18;      // the spool's inner flange, out from the side panel
const SPOOLS = [          // channels 1-4: front top, back top, front bottom, back bottom
  { Y: 12, H: 296 }, { Y: 212, H: 296 }, { Y: 12, H: 100 }, { Y: 212, H: 100 },
];
const SPOOL_COLORS = [0x2c96dc, 0xbfc2c7, 0xef8a2c, 0x2b2c30];
const BOX = { x0: X1 + 4, x1: X1 + 92, y0: 60, y1: 164, h0: 398, h1: 468 };
const BUNDLE_LEN = 420;   // box to head: bows up over the frame wherever the head is

const C = {
  frame: 0x1c1d21,
  frameEdge: 0x2a2c31,
  panel: 0x383b41,
  base: 0x18191c,
  rod: 0xc9ced6,
  screw: 0x9aa1ab,
  head: 0xc9ccd1,
  headDark: 0x1a1b1e,
  plate: 0xbfc2c6,
  pei: 0x958752,
  ifs: 0xdcdde0,
  holder: 0x9ea2a8,
  flange: 0x17181b,
  tube: 0xe8e9eb,
  cable: 0x141416,
  belt: 0x0b0c0f,
};

const mat = (color: number, extra: Partial<THREE.MeshStandardMaterialParameters> = {}) =>
  new THREE.MeshStandardMaterial({ color, roughness: 0.6, metalness: 0.2, ...extra });

// A canvas texture, drawn once (none where there's no DOM, as in the tests)
function canvasTexture(w: number, h: number, draw: (c: CanvasRenderingContext2D) => void): THREE.Texture | null {
  if (typeof document === 'undefined') return null;
  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext('2d');
  if (!ctx) return null;
  draw(ctx);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

const text = (s: string, w: number, h: number, font: string, color: string, mark = false) =>
  canvasTexture(w, h, (c) => {
    c.fillStyle = color;
    c.font = font;
    c.textBaseline = 'middle';
    let x = 0;
    if (mark) {
      // Flashforge's mark: a slanted diamond with a notch
      const s2 = h * 0.38;
      c.beginPath();
      c.moveTo(s2, h / 2 - s2); c.lineTo(2 * s2, h / 2); c.lineTo(s2, h / 2 + s2); c.lineTo(0, h / 2);
      c.closePath();
      c.fill();
      c.fillStyle = '#18191c';
      c.fillRect(s2 * 0.75, h / 2 - s2 * 0.5, s2 * 0.5, s2);
      c.fillStyle = color;
      x = 2.5 * s2;
    }
    c.fillText(s, x, h / 2 + 2);
  });

// rows of holes down a post's face (transparent between them)
const holesTexture = () => canvasTexture(32, 512, (c) => {
  c.fillStyle = '#060607';
  for (let y = 18; y < 512; y += 26) {
    c.beginPath();
    c.arc(16, y, 4.5, 0, Math.PI * 2);
    c.fill();
  }
});

// horizontal slots, five columns (the back and the side panels)
const ventTexture = (cols: number, rows: number) => canvasTexture(512, 512, (c) => {
  c.fillStyle = '#26282d';
  c.fillRect(0, 0, 512, 512);
  c.fillStyle = '#0c0d0f';
  const cw = 512 / cols, rh = 512 / rows;
  for (let i = 0; i < cols; i++) for (let j = 0; j < rows; j++) {
    const x = i * cw + cw * 0.12, y = j * rh + rh * 0.3;
    c.beginPath();
    c.roundRect(x, y, cw * 0.76, rh * 0.42, rh * 0.2);
    c.fill();
  }
});

// a perforated grille: rows of round holes in a black frame
const perfTexture = () => canvasTexture(128, 256, (c) => {
  c.fillStyle = '#16171a';
  c.fillRect(0, 0, 128, 256);
  c.fillStyle = '#050506';
  for (let y = 10; y < 250; y += 9) for (let x = 10 + ((y / 9) % 2) * 4; x < 120; x += 9) {
    c.beginPath();
    c.arc(x, y, 3, 0, Math.PI * 2);
    c.fill();
  }
});

// the warning label on the head: yellow, two black triangles
const labelTexture = () => canvasTexture(128, 64, (c) => {
  c.fillStyle = '#f2c230';
  c.fillRect(0, 0, 128, 64);
  c.fillStyle = '#121212';
  for (const x of [32, 96]) {
    c.beginPath();
    c.moveTo(x, 12); c.lineTo(x + 22, 52); c.lineTo(x - 22, 52);
    c.closePath();
    c.fill();
    c.fillStyle = '#f2c230';
    c.fillRect(x - 2, 26, 4, 14);
    c.fillStyle = '#121212';
  }
});

// the touchscreen's home page: icons down the left, the printer in the
// middle, the two temperatures on the right
const screenTexture = () => canvasTexture(400, 240, (c) => {
  c.fillStyle = '#0d0f12';
  c.fillRect(0, 0, 400, 240);
  c.fillStyle = '#171a1f';
  c.fillRect(0, 0, 52, 240);
  c.fillStyle = '#3d8bfd';
  c.beginPath(); c.arc(26, 30, 9, 0, Math.PI * 2); c.fill();
  c.fillStyle = '#8a93a3';
  for (const y of [72, 112, 152, 192]) { c.beginPath(); c.arc(26, y, 8, 0, Math.PI * 2); c.fill(); }
  c.fillStyle = '#aab2bf';
  c.font = '14px sans-serif';
  c.fillText('AD5X', 64, 20);
  // the printer
  c.strokeStyle = '#c9ced6';
  c.lineWidth = 4;
  c.strokeRect(150, 60, 90, 100);
  c.fillStyle = '#c9ced6';
  c.fillRect(185, 72, 20, 26);
  c.fillStyle = '#b59c55';
  c.fillRect(160, 140, 70, 6);
  c.fillStyle = '#aab2bf';
  c.font = '13px sans-serif';
  c.fillText('AD5X', 180, 185);
  c.font = '16px sans-serif';
  for (const [y, t] of [[78, '25°C'], [140, '25°C']] as const) {
    c.fillStyle = '#171a1f';
    c.fillRect(300, y - 22, 84, 40);
    c.fillStyle = '#e5e9f0';
    c.fillText(t, 320, y + 4);
  }
});

export class Ad5xModel {
  root = new THREE.Group();
  bed = new THREE.Group();
  beam = new THREE.Group();
  head = new THREE.Group();
  bedHeat!: THREE.MeshStandardMaterial;
  nozzleTip!: THREE.MeshStandardMaterial;
  fanBlades = new THREE.Group();
  nozzleY = NOZZLE_Y;
  partY = 0;

  private screenFaces: THREE.Mesh[] = [];
  private spools: THREE.Group[] = [];
  private spoolTubes: THREE.Mesh[] = [];
  private loaded = [true, true, true, true];
  private belts: THREE.LineSegments;
  private bundle = new THREE.Group();
  private bundleAt = new THREE.Vector2(1e9, 1e9);
  private strandMats: THREE.MeshStandardMaterial[] = [];
  private tubeMat = mat(C.tube, { roughness: 0.35, transparent: true, opacity: 0.85 });

  constructor(_profile: PrinterProfile) {
    const M = {
      frame: mat(C.frame, { metalness: 0.55, roughness: 0.42 }),
      panel: mat(C.panel, { metalness: 0.4, roughness: 0.55 }),
      base: mat(C.base, { metalness: 0.3, roughness: 0.5 }),
      rod: mat(C.rod, { metalness: 0.95, roughness: 0.18 }),
      screw: mat(C.screw, { metalness: 0.9, roughness: 0.3 }),
      head: mat(C.head, { metalness: 0.6, roughness: 0.38 }),
      headDark: mat(C.headDark, { roughness: 0.5 }),
      plate: mat(C.plate, { metalness: 0.7, roughness: 0.35 }),
      ifs: mat(C.ifs, { roughness: 0.45, metalness: 0.05 }),
      holder: mat(C.holder, { roughness: 0.45, metalness: 0.2 }),
      flange: mat(C.flange, { roughness: 0.55 }),
      black: mat(0x111214, { roughness: 0.5 }),
    };
    this.buildFrame(M);
    this.buildBed(M);
    this.buildGantry(M);
    this.buildHead(M);
    this.buildScreen(M);
    this.buildIfs(M);
    this.root.add(this.bed, this.beam, this.head, this.bundle);
    const beltGeom = new THREE.BufferGeometry();
    beltGeom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(10 * 2 * 3), 3));
    this.belts = new THREE.LineSegments(beltGeom, new THREE.LineBasicMaterial({ color: C.belt }));
    this.root.add(this.belts);
  }

  // a box from printer coordinates (x, Y, height ranges), corners rounded by r
  private box(parent: THREE.Object3D, m: THREE.Material, x0: number, x1: number, y0: number, y1: number, h0: number, h1: number, r = 0): THREE.Mesh {
    const w = x1 - x0, d = y1 - y0, hh = h1 - h0;
    const rr = Math.min(r, Math.min(w, d, hh) / 2 - 0.01);
    const g = rr > 0.2 ? new RoundedBoxGeometry(w, hh, d, 3, rr) : new THREE.BoxGeometry(w, hh, d);
    const mesh = new THREE.Mesh(g, m);
    mesh.position.set((x0 + x1) / 2, (h0 + h1) / 2, -(y0 + y1) / 2);
    parent.add(mesh);
    return mesh;
  }

  // a vertical cylinder at (X, Y)
  private cylV(parent: THREE.Object3D, m: THREE.Material, r: number, X: number, Y: number, h0: number, h1: number, seg = 16): THREE.Mesh {
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(r, r, h1 - h0, seg), m);
    mesh.position.set(X, (h0 + h1) / 2, -Y);
    parent.add(mesh);
    return mesh;
  }

  // a cylinder along X at (Y, height)
  private cylX(parent: THREE.Object3D, m: THREE.Material, r: number, x0: number, x1: number, Y: number, h: number, seg = 16): THREE.Mesh {
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(r, r, x1 - x0, seg).rotateZ(Math.PI / 2), m);
    mesh.position.set((x0 + x1) / 2, h, -Y);
    parent.add(mesh);
    return mesh;
  }

  // a cylinder along Y at (X, height)
  private cylY(parent: THREE.Object3D, m: THREE.Material, r: number, X: number, y0: number, y1: number, h: number, seg = 16): THREE.Mesh {
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(r, r, y1 - y0, seg).rotateX(Math.PI / 2), m);
    mesh.position.set(X, h, -(y0 + y1) / 2);
    parent.add(mesh);
    return mesh;
  }

  // a flat picture: facing the front (+z), the back (-z) or the right (+x)
  private decal(parent: THREE.Object3D, tex: THREE.Texture | null, w: number, h: number, at: THREE.Vector3, facing: 'front' | 'back' | 'right' | 'left' = 'front', transparent = true): THREE.Mesh | null {
    if (!tex) return null;
    const m = new THREE.MeshStandardMaterial({ map: tex, transparent, roughness: 0.6, metalness: 0.1, depthWrite: !transparent });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), m);
    mesh.position.copy(at);
    mesh.rotation.y = { front: 0, back: Math.PI, right: Math.PI / 2, left: -Math.PI / 2 }[facing];
    parent.add(mesh);
    return mesh;
  }

  private buildFrame(M: Record<string, THREE.MeshStandardMaterial>): void {
    const r = this.root;
    // the corner posts, rounded on the outside
    for (const [x0, y0] of [[X0, Y0], [X1 - POST, Y0], [X0, Y1 - POST], [X1 - POST, Y1 - POST]])
      this.box(r, M.frame, x0, x0 + POST, y0, y0 + POST, 0, H, 5);
    // their holes: the front faces and the open left side
    const holes = holesTexture();
    if (holes) {
      holes.wrapT = THREE.RepeatWrapping;
      for (const x of [X0 + POST / 2, X1 - POST / 2])
        this.decal(r, holes, 10, H - BASE_H - BAND - 20, new THREE.Vector3(x, (BASE_H + H - BAND) / 2, -Y0 + 0.4));
      for (const y of [Y0 + POST / 2, Y1 - POST / 2])
        this.decal(r, holes, 10, H - BASE_H - BAND - 20, new THREE.Vector3(X0 - 0.4, (BASE_H + H - BAND) / 2, -y), 'left');
    }
    // the band round the top
    this.box(r, M.frame, X0 + 4, X1 - 4, Y0, Y0 + 22, H - BAND, H, 3);
    this.box(r, M.frame, X0 + 4, X1 - 4, Y1 - 22, Y1, H - BAND, H, 3);
    this.box(r, M.frame, X0, X0 + 22, Y0 + 4, Y1 - 4, H - BAND, H, 3);
    this.box(r, M.frame, X1 - 22, X1, Y0 + 4, Y1 - 4, H - BAND, H, 3);
    this.decal(r, text('AD5X', 256, 80, 'bold 64px "Noto Sans", "Arial Black", sans-serif', '#f4f4f4'),
      64, 20, new THREE.Vector3(X0 + POST + 44, H - BAND / 2, -Y0 + 0.4));
    // the base: a block with the badge on its front, feet under the posts
    this.box(r, M.base, X0, X1, Y0, Y1, 8, BASE_H, 6);
    this.box(r, M.panel, X0 + POST, X1 - POST, Y0 + POST, Y1 - POST, BASE_H - 1, BASE_H + 1);
    for (const [x, y] of [[X0 + 22, Y0 + 22], [X1 - 22, Y0 + 22], [X0 + 22, Y1 - 22], [X1 - 22, Y1 - 22]])
      this.cylV(r, M.black, 13, x, y, 0, 8);
    this.decal(r, text('FLASHFORGE', 720, 96, 'bold 78px "Noto Sans", "Arial Black", sans-serif', '#d9dbe0', true),
      168, 22.4, new THREE.Vector3(110, BASE_H / 2 + 2, -Y0 + 0.4));
    // the back: a panel between the posts, vents over most of it
    this.box(r, M.panel, X0 + POST - 2, X1 - POST + 2, Y1 - 5, Y1 - 1, BASE_H, H - BAND);
    this.decal(r, ventTexture(5, 12), W - 2 * POST - 70, 170, new THREE.Vector3(110, BASE_H + 115, -Y1 - 0.4), 'back', false);
    this.box(r, M.black, X0 + 60, X1 - 150, Y1 - 1, Y1 + 2, 10, 50, 3); // the power inlet's recess
    // the right side: a panel (the IFS hangs on it), a vent behind the spools
    this.box(r, M.panel, X1 - 5, X1 - 1, Y0 + POST - 2, Y1 - POST + 2, BASE_H, H - BAND);
    this.decal(r, ventTexture(3, 14), 160, 220, new THREE.Vector3(X1 - 0.6, BASE_H + 170, -110), 'right', false);
  }

  private buildBed(M: Record<string, THREE.MeshStandardMaterial>): void {
    const b = this.bed;
    // the plate: thick aluminum, the sheet on it (local y 0 is the sheet's top)
    this.box(b, M.plate, -14, 234, -14, 236, -22, -2, 4);
    this.bedHeat = mat(C.pei, { roughness: 0.88, metalness: 0.15, emissive: new THREE.Color(0xff3300), emissiveIntensity: 0 });
    this.box(b, this.bedHeat, -8, 228, -10, 230, -2, 0, 1);
    // the handle: a wide light bar on the plate's front edge
    this.box(b, mat(0xc9ccd0, { metalness: 0.6, roughness: 0.35 }), 50, 170, -24, -12, -17, -5, 4);
    // under the plate (the owner's photo from below): the black carrier,
    // held to the plate by a leveling bolt in each corner
    this.box(b, M.black, -4, 224, -6, 226, -34, -24, 3);
    for (const [x, y] of [[8, 6], [212, 6], [8, 214], [212, 214]]) {
      this.cylV(b, M.rod, 2.5, x, y, -40, -20, 10);
      this.box(b, M.rod, x - 4.5, x + 4.5, y - 4.5, y + 4.5, -41, -36, 1);
    }
    // the heater's light gray cover under the carrier, a black plug box on it
    this.box(b, mat(0xb4b7bc, { roughness: 0.6, metalness: 0.2 }), 34, 186, 28, 196, -42, -34, 10);
    this.box(b, M.black, 92, 132, 94, 130, -58, -42, 3);
    // the lifters' brackets: beside the plate out round each front corner's
    // screw and rod (a green arrow on top), and back to the middle one
    const arrow = mat(0x6fcf5a, { emissive: new THREE.Color(0x2f7a22), emissiveIntensity: 0.4 });
    for (const [x, sx] of Z_FRONT.map((x) => [x, Math.sign(x - 110)])) {
      const rod = x + Z_ROD_DX * sx, inner = sx < 0 ? -14 : 234;
      this.box(b, M.black, Math.min(rod + 10 * sx, inner), Math.max(rod + 10 * sx, inner), -16, 18, -30, -6, 3);
      this.box(b, M.black, Math.min(x, rod) - 10, Math.max(x, rod) + 10, Z_FRONT_Y - 12, Z_FRONT_Y + 12, -44, -6, 4);
      const tri = new THREE.Mesh(new THREE.CircleGeometry(4, 3).rotateX(-Math.PI / 2).rotateY(sx < 0 ? 0 : Math.PI), arrow);
      tri.position.set((x + inner) / 2, -5.8, -1);
      b.add(tri);
    }
    this.box(b, M.black, 72, 148, 224, Z_BACK_Y + 14, -34, -14, 3);
  }

  private buildGantry(M: Record<string, THREE.MeshStandardMaterial>): void {
    const r = this.root;
    const rail = NOZZLE_Y + RAIL;
    // Z: in each front corner a lead screw with its smooth rod beside it
    // (outside), up to a block under the Y rod; the motors are under the
    // floor, a collar where each comes through
    for (const x of Z_FRONT) {
      const rod = x + Z_ROD_DX * Math.sign(x - 110);
      this.cylV(r, M.screw, 4, x, Z_FRONT_Y, BASE_H, rail - 18, 12);
      this.cylV(r, M.rod, 4, rod, Z_FRONT_Y, BASE_H, rail - 18);
      this.box(r, M.black, Math.min(x, rod) - 10, Math.max(x, rod) + 10, Z_FRONT_Y - 12, Z_FRONT_Y + 12, rail - 30, rail - 16, 3);
      for (const cx of [x, rod]) this.cylV(r, M.rod, 7, cx, Z_FRONT_Y, BASE_H, BASE_H + 4);
    }
    // at the back: a lead screw between two rods, in a channel in the wall
    this.cylV(r, M.screw, 4, 110, Z_BACK_Y, BASE_H, H - BAND - 10, 12);
    for (const x of [80, 140]) this.cylV(r, M.rod, 4, x, Z_BACK_Y, BASE_H, H - BAND - 10);
    for (const x of [80, 110, 140]) this.cylV(r, M.rod, 7, x, Z_BACK_Y, BASE_H, BASE_H + 4);
    this.box(r, M.black, 66, 154, Z_BACK_Y - 12, Z_BACK_Y + 14, H - BAND - 20, H - BAND, 2);
    this.box(r, mat(0x15161a, { roughness: 0.7 }), 58, 162, Z_BACK_Y + 16, Y1 - 5, BASE_H, H - BAND);
    // the back wall's grilles, right of the channel
    const perf = perfTexture();
    for (const [h0, h1] of [[BASE_H + 30, BASE_H + 130], [BASE_H + 175, BASE_H + 320]])
      this.decal(r, perf, 62, h1 - h0, new THREE.Vector3(205, (h0 + h1) / 2, -(Y1 - 5) + 0.4), 'front', false);
    // the Y rods along the sides, their brackets at both ends
    for (const x of RAIL_X) {
      this.cylY(r, M.rod, 4, x, Y0 + 14, Y1 - 14, rail);
      for (const y of [Y0 + 14, Y1 - 30]) this.box(r, M.frame, x - 12, x + 12, y, y + 16, rail - 14, rail + 14, 2);
    }
    // the motors in the back corners, the idlers in the front ones
    for (const x of RAIL_X) {
      this.box(r, M.black, x - 21, x + 21, Y1 - 64, Y1 - 22, rail + 10, rail + 46, 3);
      this.cylV(r, M.screw, 7, x, Y1 - 43, rail - 4, rail + 10);
      this.cylV(r, M.screw, 6, x, Y0 + 40, rail - 4, rail + 8);
    }
    // the beam (moves in Y): two rods along X behind the head, end blocks on the Y rods
    const bm = this.beam;
    for (const h of [RAIL + 10, RAIL - 12]) this.cylX(bm, M.rod, 4, RAIL_X[0] + 10, RAIL_X[1] - 10, 34, NOZZLE_Y + h);
    for (const x of RAIL_X) this.box(bm, M.frame, x - 14, x + 14, 14, 52, NOZZLE_Y + RAIL - 24, NOZZLE_Y + RAIL + 20, 3);
  }

  private buildHead(M: Record<string, THREE.MeshStandardMaterial>): void {
    const h = this.head;
    // the body: brushed silver, the back block round the rods
    this.box(h, M.head, -28, 28, -24, 26, 16, 88, 7);
    this.box(h, M.headDark, -24, 24, 24, 46, 46, 92, 4);
    // the fan's grille on the front, its rotor behind
    const ring = new THREE.Mesh(new THREE.TorusGeometry(15, 2.4, 10, 32), M.headDark);
    ring.position.set(0, 60, 24.5);
    h.add(ring);
    const face = new THREE.Mesh(new THREE.CircleGeometry(13, 32), mat(0x2a2c30, { roughness: 0.7 }));
    face.position.set(0, 60, 24.2);
    h.add(face);
    const hub = new THREE.Mesh(new THREE.CylinderGeometry(5, 5, 2, 20).rotateX(Math.PI / 2), M.head);
    hub.position.set(0, 60, 25.2);
    h.add(hub);
    const blade = mat(0x8a909b, { roughness: 0.5 });
    for (let i = 0; i < 9; i++) {
      const g = new THREE.Group();
      const b = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.8, 7.5), blade);
      b.position.set(0, 0, 8.5);
      b.rotation.z = 0.45;
      g.add(b);
      g.rotation.y = (i / 9) * Math.PI * 2;
      this.fanBlades.add(g);
    }
    const fan = new THREE.Group();
    fan.add(this.fanBlades);
    fan.rotation.x = Math.PI / 2;
    fan.position.set(0, 60, 24.6);
    h.add(fan);
    // the label under the fan
    this.decal(h, labelTexture(), 18, 9, new THREE.Vector3(0, 33, 24.3), 'front', false);
    // the black lower part, the nozzle
    this.box(h, M.headDark, -20, 20, -16, 18, 6, 18, 3);
    this.box(h, mat(0x7c828c, { metalness: 0.8, roughness: 0.3 }), -6, 6, -6, 6, 3, 7);
    this.nozzleTip = mat(0xb5892f, { metalness: 0.9, roughness: 0.25, emissive: new THREE.Color(0xff4500), emissiveIntensity: 0 });
    const cone = new THREE.Mesh(new THREE.ConeGeometry(3, 4, 16), this.nozzleTip);
    cone.rotation.x = Math.PI;
    cone.position.y = 2;
    h.add(cone);
    // on top: the tube's fitting and the cable's plug
    this.cylV(h, M.holder, 7, 0, 4, 88, 100);
    this.box(h, M.headDark, 10, 22, -6, 8, 88, 98, 2);
  }

  private buildScreen(M: Record<string, THREE.MeshStandardMaterial>): void {
    const s = new THREE.Group();
    s.add(new THREE.Mesh(new RoundedBoxGeometry(128, 78, 14, 3, 5), M.black));
    const tex = screenTexture();
    if (tex) {
      const face = new THREE.Mesh(new THREE.PlaneGeometry(108, 64), new THREE.MeshBasicMaterial({ map: tex }));
      face.position.z = 7.2;
      s.add(face);
      this.screenFaces.push(face);
    }
    s.rotation.x = -0.42;
    s.position.set(150, H + 30, -Y0 - 6);
    this.root.add(s);
    // its stand on the band
    this.box(this.root, M.black, 135, 165, Y0 + 6, Y0 + 24, H - 2, H + 14, 3);
  }

  // spool geometry, axis along X, its inner face at x 0
  private spool(color: number, M: Record<string, THREE.MeshStandardMaterial>): THREE.Group {
    const g = new THREE.Group();
    const sh = new THREE.Shape();
    sh.absarc(0, 0, SPOOL_R, 0, Math.PI * 2, false);
    const hole = new THREE.Path();
    hole.absarc(0, 0, 27, 0, Math.PI * 2, true);
    sh.holes.push(hole);
    // five windows, the filament shows through
    for (let i = 0; i < 5; i++) {
      const a0 = (i / 5) * Math.PI * 2 + 0.16, a1 = ((i + 1) / 5) * Math.PI * 2 - 0.16;
      const w = new THREE.Path();
      w.absarc(0, 0, 84, a0, a1, false);
      w.absarc(0, 0, 40, a1, a0, true);
      sh.holes.push(w);
    }
    const fg = new THREE.ExtrudeGeometry(sh, { depth: 4, bevelEnabled: false, curveSegments: 24 }).rotateY(Math.PI / 2);
    for (const x of [0, SPOOL_W - 4]) {
      const f = new THREE.Mesh(fg, M.flange);
      f.position.x = x;
      g.add(f);
    }
    const fil = new THREE.Mesh(new THREE.CylinderGeometry(82, 82, SPOOL_W - 8, 40).rotateZ(Math.PI / 2), mat(color, { roughness: 0.55 }));
    fil.position.x = SPOOL_W / 2;
    g.add(fil);
    const core = new THREE.Mesh(new THREE.CylinderGeometry(30, 30, SPOOL_W, 24, 1, true).rotateZ(Math.PI / 2), M.flange);
    core.position.x = SPOOL_W / 2;
    g.add(core);
    return g;
  }

  private buildIfs(M: Record<string, THREE.MeshStandardMaterial>): void {
    const r = this.root;
    SPOOLS.forEach((p, i) => {
      // the holder: a gray triangular hub through the spool, a boss on the panel
      this.cylX(r, M.holder, 22, X1, X1 + 10, p.Y, p.H, 24);
      const tri = this.cylX(r, M.holder, 26, X1 + 10, X1 + SPOOL_IN + SPOOL_W + 10, p.Y, p.H, 3);
      tri.rotation.x = Math.PI / 6;
      this.cylX(r, M.rod, 6, X1 + SPOOL_IN + SPOOL_W + 8, X1 + SPOOL_IN + SPOOL_W + 14, p.Y, p.H);
      const s = this.spool(SPOOL_COLORS[i], M);
      s.position.set(X1 + SPOOL_IN, p.H, -p.Y);
      r.add(s);
      this.spools.push(s);
    });
    // the IFS's box over the spools, its four ports underneath
    this.box(r, M.ifs, BOX.x0, BOX.x1, BOX.y0, BOX.y1, BOX.h0, BOX.h1, 7);
    const ports = [0, 1, 2, 3].map((i) => BOX.y0 + 22 + i * 20);
    for (const y of ports) this.cylV(r, M.holder, 4, X1 + 60, y, BOX.h0 - 8, BOX.h0);
    // a tube from each port down to its spool, outside the spools
    const portOf = [0, 3, 1, 2]; // front spools from the front ports
    SPOOLS.forEach((p, i) => {
      const y = ports[portOf[i]];
      const pts = [
        new THREE.Vector3(X1 + 60, BOX.h0 - 8, -y),
        new THREE.Vector3(X1 + 60, BOX.h0 - 30, -y),
        new THREE.Vector3(X1 + SPOOL_IN + SPOOL_W + 6, p.H + SPOOL_R * 0.55, -(y + p.Y) / 2),
        new THREE.Vector3(X1 + SPOOL_IN + SPOOL_W - 6, p.H + 40, -p.Y),
      ];
      const tm = mat(SPOOL_COLORS[i], { roughness: 0.35, transparent: true, opacity: 0.9 });
      this.strandMats.push(tm);
      const t = new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 24, 1.8, 8), tm);
      r.add(t);
      this.spoolTubes.push(t);
    });
  }

  /** The IFS's channels (Peripherals): a spool shows where its channel holds one */
  setLanes(lanes: { lane: number; loaded: boolean }[]): void {
    let changed = false;
    for (const l of lanes) {
      if (l.lane < 1 || l.lane > 4) continue;
      const i = l.lane - 1;
      if (this.loaded[i] !== l.loaded) { this.loaded[i] = l.loaded; changed = true; }
    }
    if (!changed) return;
    this.spools.forEach((s, i) => { s.visible = this.loaded[i]; });
    this.spoolTubes.forEach((t, i) => { t.material = this.loaded[i] ? this.strandMats[i] : this.tubeMat; });
    this.bundleAt.set(1e9, 1e9); // the bundle's tubes too
  }

  setPowered(on: boolean): void {
    for (const f of this.screenFaces) f.visible = on;
  }

  // The bundle from the box's top to the head's: four tubes round the black cable
  private updateBundle(x: number, y: number): void {
    if (Math.abs(x - this.bundleAt.x) < 1 && Math.abs(y - this.bundleAt.y) < 1) return;
    this.bundleAt.set(x, y);
    for (const c of this.bundle.children) (c as THREE.Mesh).geometry.dispose();
    this.bundle.clear();
    const a: Vec = [(BOX.x0 + BOX.x1) / 2, (BOX.y0 + BOX.y1) / 2, BOX.h1];
    const b: Vec = [x, y + 4, NOZZLE_Y + 100];
    const { points } = cableCurve({ pos: a, dir: [-0.15, 0, 1] }, { pos: b, dir: [0, 0, 1] }, BUNDLE_LEN, 40);
    const P = points.map((p) => new THREE.Vector3(p[0], p[2], -p[1]));
    const up = new THREE.Vector3(0, 1, 0);
    const strand = (dx: number, dy: number, r: number, m: THREE.Material) => {
      const pts = P.map((p, i) => {
        const t = P[Math.min(i + 1, P.length - 1)].clone().sub(P[Math.max(i - 1, 0)]).normalize();
        let side = new THREE.Vector3().crossVectors(t, up);
        if (side.lengthSq() < 1e-6) side = new THREE.Vector3(0, 0, 1);
        side.normalize();
        const n = new THREE.Vector3().crossVectors(side, t).normalize();
        return p.clone().addScaledVector(side, dx).addScaledVector(n, dy);
      });
      this.bundle.add(new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 48, r, 8), m));
    };
    const cable = mat(C.cable, { roughness: 0.5 });
    strand(0, 0, 2.6, cable);
    [[-4.6, 0], [4.6, 0], [0, 4.6], [0, -4.6]].forEach(([dx, dy], i) =>
      strand(dx, dy, 2, this.loaded[i] ? this.strandMats[i] : this.tubeMat));
  }

  // two belt loops: each motor along its side to the beam's end, along the
  // beam to the head; the returns along the outside
  private updateBelts(x: number, y: number): void {
    const hh = NOZZLE_Y + RAIL + 24;
    const arr = this.belts.geometry.getAttribute('position') as THREE.BufferAttribute;
    const [xa, xb] = RAIL_X;
    const yb = Y1 - 43, yf = Y0 + 40;
    const segs: number[][] = [
      [xa + 6, yb, xa + 6, y], [xa + 6, y, x - 24, y],
      [xb - 6, yb, xb - 6, y], [xb - 6, y, x + 24, y],
      [xa - 6, yb, xa - 6, yf], [xa - 6, yf, xa + 6, yf],
      [xb + 6, yb, xb + 6, yf], [xb + 6, yf, xb - 6, yf],
      [xa + 6, yf, xa + 6, y], [xb - 6, yf, xb - 6, y],
    ];
    segs.forEach((s, i) => {
      const d = i % 2 ? 3 : 0;
      arr.setXYZ(i * 2, s[0], hh + d, -s[1]);
      arr.setXYZ(i * 2 + 1, s[2], hh + d, -s[3]);
    });
    arr.needsUpdate = true;
  }

  update(pos: ArrayLike<number>, _dt: number, _printer?: unknown): void {
    this.head.position.set(pos[0], NOZZLE_Y, -pos[1]);
    this.beam.position.z = -pos[1];
    this.updateBelts(pos[0], pos[1]);
    this.updateBundle(pos[0], pos[1]);
  }
}
