// The 3D view of a linear delta (the FLSun T1, V400): three towers, a
// carriage on each, a pair of arms from each carriage to the effector, and
// a fixed round bed. The bed stays put; the effector moves in X, Y and Z,
// and the carriages ride at the heights Klipper's delta kinematics give for
// the nozzle's position.
//
// The T1 gets its cabinet: a black shell, six-sided in plan (a wide front,
// clipped front corners, two long sides meeting at a narrow back), tinted
// glass on the front door and the sides, the logo over the door, the
// touchscreen under it; inside, black towers and arms, the spool hanging
// under the top, the cooling hose down to the head, an LED strip on the
// right tower and a gold PEI bed. The V400 is open: three tall black towers
// with rounded covers, a black band round the top (the logo on the front,
// a light plate under it) and round the base, the spool on top, a black
// cable bundle down to the head, a gold PEI bed and the touchscreen
// standing on its own in front. Any other delta gets a plain open frame.
//
// Coordinates as scene.ts: printer X -> three x, printer Y -> three -z,
// printer Z -> three y (up). The bed's surface is at y 0 (the nozzle's
// Z 0). Proportions follow photos of the T1, scaled by each printer's
// geometry, not measured.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import * as THREE from 'three';
import type { PrinterProfile } from '../sim/profiles';
import { carriages, towers } from '../sim/delta';

// a plain open frame
const C = {
  frame: 0x566079,
  rail: 0x9aa3b2,
  carriage: 0x4c566a,
  arm: 0x1d1f24,
  joint: 0xb0b6c2,
  effector: 0x4c566a,
  accent: 0x88c0d0,
  bedPlate: 0x23262d,
  bedSurface: 0x2a2d33,
  hotend: 0x8a919e,
};
// the T1 and the V400: black throughout
const T = {
  shell: 0x141519,
  trim: 0x1f2126,
  glass: 0x262c34,
  tower: 0x24262b,
  rail: 0x4a4f58,
  carriage: 0x1b1c20,
  arm: 0x18191c,
  joint: 0x9aa0aa,
  head: 0x18191d,
  bedPlate: 0x1a1b1f,
  pei: 0x9c8550,
  hose: 0xdedfe2,
  spool: 0x2f63d1,
  led: 0xf2f6ff,
  hotend: 0x8a919e,
};
const EFFECTOR_R = 40;      // the arms' joints on the effector, from its center
const JOINT_ABOVE = 32;     // the effector's joints above the nozzle tip
const ARM_SPREAD = 50;      // the two arms of a pair, apart
const RAIL_OUT = 22;        // the tower's rail behind the carriage's joints
const BASE_H = 90;          // the open frame's base under the bed
const TOP_MARGIN = 45;      // the top above the carriages' highest point
const T1_FLOOR = -112;      // the T1's cabinet: its floor under the bed
const T1_PLINTH = -20;      // the top of its base (the floor inside)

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

function logoTexture(color = '#f2f2f2'): THREE.Texture | null {
  return canvasTexture(512, 128, (c) => {
    c.fillStyle = color;
    c.font = 'bold 96px "Noto Sans", "Arial Black", sans-serif';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText('FLSUN', 256, 68);
  });
}

export class DeltaModel {
  root = new THREE.Group();
  bed = new THREE.Group();
  beam = new THREE.Group();   // none on a delta (the scene's interface)
  head = new THREE.Group();
  private screenFaces: THREE.Mesh[] = [];   // the touchscreen's picture: dark without power
  bedHeat: THREE.MeshStandardMaterial;
  nozzleTip: THREE.MeshStandardMaterial;
  fanBlades = new THREE.Group();
  nozzleY = 0;
  partY = 0;
  /** the bed doesn't move: the scene leaves it where it is */
  readonly fixedBed = true;

  private profile: PrinterProfile;
  private t1: boolean;
  private v400: boolean;
  private towerXY: [number, number][];
  private carriageMeshes: THREE.Group[] = [];
  private arms: THREE.Mesh[] = [];
  private balls: THREE.Mesh[] = [];
  private armMat: THREE.MeshStandardMaterial;
  private topH: number;
  // the T1's cooling hose: rebuilt when the head has moved
  private hose: THREE.Mesh | null = null;
  private hoseMat: THREE.MeshStandardMaterial | null = null;
  private hoseAt = new THREE.Vector3(1e9, 0, 0);
  private hoseR = 9;
  private hoseTop = new THREE.Vector3();

  constructor(profile: PrinterProfile) {
    this.profile = profile;
    this.t1 = profile.id === 'flsunt1';
    this.v400 = profile.id === 'flsunv400';
    const dark = this.t1 || this.v400;
    const g = profile.delta!;
    const mat = (color: number, extra: Partial<THREE.MeshStandardMaterialParameters> = {}) =>
      new THREE.MeshStandardMaterial({ color, roughness: 0.6, metalness: 0.2, ...extra });
    this.towerXY = towers(g);
    const jointR = g.radius + EFFECTOR_R;     // the carriages' joints, from the center
    const railR = jointR + RAIL_OUT;
    this.topH = g.endstopZ + Math.sqrt(g.arm * g.arm - g.radius * g.radius) + JOINT_ABOVE + TOP_MARGIN;
    const topH = this.topH;
    const K = dark ? T : C;

    if (this.t1) this.buildCabinet(g.printRadius, railR, mat);
    else if (this.v400) this.buildV400Frame(railR, mat);
    else {
      // base and top: rounded triangles around the towers
      const plate = (h: number, y: number) => {
        const shape = new THREE.Shape();
        const corners = this.towerXY.map(([x, yy]) => {
          const s = railR / g.radius + 0.12;
          return new THREE.Vector2(x * s, yy * s);
        });
        corners.forEach((p, i) => (i ? shape.lineTo(p.x, p.y) : shape.moveTo(p.x, p.y)));
        shape.closePath();
        const geo = new THREE.ExtrudeGeometry(shape, { depth: h, bevelEnabled: true, bevelSize: 18, bevelThickness: 4, bevelSegments: 4 });
        geo.rotateX(-Math.PI / 2); // the shape's x, y -> three x, -z; depth -> up
        const m = new THREE.Mesh(geo, mat(C.frame));
        m.position.y = y;
        return m;
      };
      this.root.add(plate(BASE_H - 12, -BASE_H));
      this.root.add(plate(30, topH));
    }

    // towers: a rail each, from the base to the top
    const bottom = this.t1 ? T1_PLINTH : -BASE_H;
    const railH = topH - bottom;
    for (const [x, y] of this.towerXY) {
      const s = railR / g.radius;
      const tower = new THREE.Group();
      tower.position.set(x * s, bottom + railH / 2, -y * s);
      tower.rotation.y = -Math.atan2(-y, x);
      if (this.t1) {
        // a black channel, its rail on the inner face
        tower.add(new THREE.Mesh(new THREE.BoxGeometry(22, railH, 46), mat(T.tower, { roughness: 0.7 })));
        const rail = new THREE.Mesh(new THREE.BoxGeometry(4, railH - 40, 14), mat(T.rail, { metalness: 0.6, roughness: 0.35 }));
        rail.position.x = -13;
        tower.add(rail);
      } else if (this.v400) {
        // the extrusion, its rail on the inner face, and the rounded cover
        // over its outer side
        const ext = new THREE.Mesh(new THREE.BoxGeometry(28, railH, 64), mat(T.tower, { roughness: 0.55 }));
        tower.add(ext);
        const rail = new THREE.Mesh(new THREE.BoxGeometry(4, railH - 120, 14), mat(T.rail, { metalness: 0.6, roughness: 0.35 }));
        rail.position.x = -16;
        tower.add(rail);
        const cover = new THREE.Mesh(
          new THREE.CylinderGeometry(34, 34, railH + 4, 28, 1, false, 0, Math.PI),
          mat(T.shell, { roughness: 0.35, metalness: 0.35, side: THREE.DoubleSide }),
        );
        cover.position.x = 14;
        tower.add(cover);
        // the cover's two grooves
        for (const z of [-22, 22]) {
          const groove = new THREE.Mesh(new THREE.BoxGeometry(2, railH + 4, 2), mat(0x3a3d44, { metalness: 0.5 }));
          groove.position.set(14 + Math.sqrt(34 * 34 - z * z), 0, z);
          tower.add(groove);
        }
      } else {
        tower.add(new THREE.Mesh(new THREE.BoxGeometry(30, railH, 30), mat(C.rail, { metalness: 0.6, roughness: 0.35 })));
      }
      this.root.add(tower);
    }

    if (this.t1) {
      // the cross bars between the back tower and each front one
      const s = railR / g.radius;
      const back = this.towerXY[2];
      for (const t of [this.towerXY[0], this.towerXY[1]]) {
        const a = new THREE.Vector3(t[0] * s, 0, -t[1] * s);
        const b = new THREE.Vector3(back[0] * s, 0, -back[1] * s);
        const d = b.clone().sub(a);
        const bar = new THREE.Mesh(new THREE.BoxGeometry(d.length(), 34, 10), mat(T.tower, { roughness: 0.7 }));
        bar.position.copy(a).addScaledVector(d, 0.5);
        bar.position.y = topH * 0.47;
        bar.rotation.y = -Math.atan2(d.z, d.x);
        // outside the carriages' path: pushed out from the center
        const out = bar.position.clone().setY(0).normalize().multiplyScalar(12);
        bar.position.add(out);
        this.root.add(bar);
      }
      // the LED strip down the right (B) tower's inner face
      const [bx, by] = this.towerXY[1];
      const strip = new THREE.Group();
      strip.position.set(bx * s, bottom + railH * 0.55, -by * s);
      strip.rotation.y = Math.atan2(by, bx);
      const led = new THREE.Mesh(
        new THREE.BoxGeometry(3, railH * 0.7, 6),
        new THREE.MeshStandardMaterial({ color: T.led, emissive: new THREE.Color(T.led), emissiveIntensity: 1.6 }),
      );
      led.position.set(-12, 0, 17);   // on the inner face, beside the rail
      strip.add(led);
      this.root.add(strip);
      const glow = new THREE.PointLight(0xe8eeff, 0.9, 0, 0);
      glow.position.set(bx * s * 0.75, topH * 0.6, -by * s * 0.75);
      this.root.add(glow);
    }

    // the bed: a round plate on the base, its surface at y 0
    const bedR = g.printRadius + 12;
    const plateMesh = new THREE.Mesh(new THREE.CylinderGeometry(bedR + (this.t1 ? 6 : 0), bedR + (this.t1 ? 6 : 0), 6, 96), mat(K.bedPlate));
    plateMesh.position.y = -9;
    this.bedHeat = dark
      ? mat(T.pei, { metalness: 0.45, roughness: 0.55, emissive: new THREE.Color(0xff4010), emissiveIntensity: 0 })
      : mat(C.bedSurface, { emissive: new THREE.Color(0xff4010), emissiveIntensity: 0, roughness: 0.8 });
    const surface = new THREE.Mesh(new THREE.CylinderGeometry(bedR - 2, bedR - 2, 6, 96), this.bedHeat);
    surface.position.y = -3;
    this.bed.add(plateMesh, surface);
    if (this.t1) {
      // the bed's stand under it, down to the floor
      const stand = new THREE.Mesh(new THREE.CylinderGeometry(60, 70, -12 - T1_PLINTH, 32), mat(T.trim));
      stand.position.y = (T1_PLINTH - 12) / 2;
      this.bed.add(stand);
    }
    if (this.v400) {
      // the round black base the bed sits on
      const stand = new THREE.Mesh(new THREE.CylinderGeometry(bedR + 4, bedR + 10, BASE_H - 12, 64), mat(T.trim, { roughness: 0.5 }));
      stand.position.y = -12 - (BASE_H - 12) / 2;
      this.bed.add(stand);
    }
    this.root.add(this.bed);

    // carriages
    for (let i = 0; i < 3; i++) {
      const [x, y] = this.towerXY[i];
      const c = new THREE.Group();
      const s = (jointR + RAIL_OUT / 2) / g.radius;
      const body = new THREE.Mesh(new THREE.BoxGeometry(this.t1 ? 20 : 26, this.t1 ? 48 : 60, ARM_SPREAD + (this.t1 ? 16 : 24)), mat(K.carriage));
      c.add(body);
      c.position.set(x * s, 0, -y * s);
      c.rotation.y = Math.atan2(y, x);
      this.carriageMeshes.push(c);
      this.root.add(c);
    }

    // the effector and the hotend (the nozzle tip at the group's origin)
    this.nozzleTip = mat(0xd9a441, { metalness: 0.8, roughness: 0.3, emissive: new THREE.Color(0xff5a1a), emissiveIntensity: 0 });
    const tip = new THREE.Mesh(new THREE.ConeGeometry(4, 6, 20), this.nozzleTip);
    tip.rotation.x = Math.PI;
    tip.position.y = 3;
    const blade = new THREE.Mesh(new THREE.BoxGeometry(28, 1.5, 4), mat(C.accent));
    const blade2 = blade.clone();
    blade2.rotation.y = Math.PI / 2;
    this.fanBlades.add(blade, blade2);
    this.fanBlades.rotation.x = Math.PI / 2;
    if (this.t1) this.buildT1Head(tip, mat);
    else if (this.v400) this.buildV400Head(tip, mat);
    else {
      const effColor = this.v400 ? T.head : C.effector;
      const eff = new THREE.Mesh(new THREE.CylinderGeometry(EFFECTOR_R + 8, EFFECTOR_R + 8, 10, 6), mat(effColor));
      eff.position.y = JOINT_ABOVE;
      eff.rotation.y = Math.PI / 6;
      const hotend = new THREE.Mesh(new THREE.CylinderGeometry(9, 11, JOINT_ABOVE - 6, 24), mat(C.hotend, { metalness: 0.7, roughness: 0.3 }));
      hotend.position.y = (JOINT_ABOVE - 6) / 2 + 4;
      // the part-cooling fan on the effector
      const fanBox = new THREE.Mesh(new THREE.BoxGeometry(34, 34, 10), mat(effColor));
      fanBox.position.set(0, JOINT_ABOVE + 26, 0);
      this.fanBlades.position.set(0, JOINT_ABOVE + 26, 5.5);
      this.head.add(eff, hotend, tip, fanBox, this.fanBlades);
    }
    this.root.add(this.head);

    // the arms: a pair a tower, unit-length cylinders stretched each frame,
    // a ball joint at each end on the FLSuns
    this.armMat = mat(K.arm, { metalness: 0.3, roughness: 0.5 });
    const ballMat = mat(T.joint, { metalness: 0.8, roughness: 0.25 });
    for (let i = 0; i < 6; i++) {
      const arm = new THREE.Mesh(new THREE.CylinderGeometry(this.t1 ? 4 : 3, this.t1 ? 4 : 3, 1, 12), this.armMat);
      this.arms.push(arm);
      this.root.add(arm);
      if (dark)
        for (let k = 0; k < 2; k++) {
          const ball = new THREE.Mesh(new THREE.SphereGeometry(5.5, 14, 10), ballMat);
          this.balls.push(ball);
          this.root.add(ball);
        }
    }

    // a spool, its axis along x
    const makeSpool = (color: number) => {
      const spool = new THREE.Group();
      const flange = mat(0x1c1d21, { roughness: 0.5 });
      for (const x of [-34, 34]) {
        const f = new THREE.Mesh(new THREE.CylinderGeometry(100, 100, 4, 64), flange);
        f.rotation.z = Math.PI / 2;
        f.position.x = x;
        spool.add(f);
      }
      const fil = new THREE.Mesh(new THREE.CylinderGeometry(88, 88, 64, 64), mat(color, { roughness: 0.45 }));
      fil.rotation.z = Math.PI / 2;
      spool.add(fil);
      const rod = new THREE.Mesh(new THREE.CylinderGeometry(6, 6, 120, 16), mat(T.rail, { metalness: 0.7, roughness: 0.3 }));
      rod.rotation.z = Math.PI / 2;
      spool.add(rod);
      return spool;
    };
    if (this.v400) {
      // the spool on top, at the back, facing the front; its holder
      const spool = makeSpool(0xd8dadf);
      spool.rotation.y = Math.PI / 2;
      const sy = topH + 40 + 110;
      const sz = -railR * 0.45;
      spool.position.set(0, sy, sz);
      this.root.add(spool);
      const holder = new THREE.Mesh(new THREE.BoxGeometry(16, sy - topH, 10), mat(T.tower));
      holder.position.set(0, topH + (sy - topH) / 2, sz - 50);
      this.root.add(holder);
      // the cable bundle down to the head
      this.hoseMat = mat(0x111214, { roughness: 0.7 });
      this.hoseR = 5;
      this.hoseTop.set(0, topH - 20, -railR * 0.35);
    }
    if (this.t1) {
      // the spool, hanging under the top, its axis across
      const spool = makeSpool(T.spool);
      spool.position.set(0, topH - 120, -60);
      this.root.add(spool);
      // the hose
      const stripes = canvasTexture(64, 8, (c) => {
        c.fillStyle = '#e4e5e8';
        c.fillRect(0, 0, 64, 8);
        c.fillStyle = '#9a9ca2';
        for (let x = 0; x < 64; x += 8) c.fillRect(x, 0, 3, 8);
      });
      if (stripes) {
        stripes.wrapS = stripes.wrapT = THREE.RepeatWrapping;
        stripes.repeat.set(70, 1);
      }
      this.hoseMat = mat(T.hose, { roughness: 0.6, metalness: 0.05, ...(stripes ? { map: stripes } : {}) });
      this.hoseTop.set(-75, topH - 40, 10);   // beside the spool
    }
    this.update([0, 0, g.endstopZ - 50, 0], 0);
  }

  // The T1's cabinet round the frame
  // The V400's open frame round the towers: black bands joining them at the
  // top (the logo on the front one, a light plate under them) and at the
  // base, the power switch, the touchscreen standing in front
  private buildV400Frame(railR: number,
    mat: (color: number, extra?: Partial<THREE.MeshStandardMaterialParameters>) => THREE.MeshStandardMaterial): void {
    const topH = this.topH;
    const r = this.profile.delta!.radius;
    const P = this.towerXY.map(([x, y]) => new THREE.Vector3(x * railR / r, 0, -y * railR / r));
    const black = mat(T.shell, { roughness: 0.4, metalness: 0.3 });
    // a band between two towers, on the frame's outer side
    const band = (a: THREE.Vector3, b: THREE.Vector3, y: number, h: number) => {
      const mid = a.clone().add(b).multiplyScalar(0.5);
      const o = mid.clone().normalize();
      const m = new THREE.Mesh(new THREE.BoxGeometry(a.distanceTo(b), h, 6), black);
      m.position.copy(mid).addScaledVector(o, 26);
      m.position.y = y;
      m.rotation.y = Math.atan2(o.x, o.z);
      this.root.add(m);
      return m;
    };
    const edges: [number, number][] = [[0, 1], [1, 2], [2, 0]];   // 0-1: the front
    const topY = topH - 25, bandH = 74;
    const baseY = -BASE_H + 36;
    for (const [i, j] of edges) {
      const t = band(P[i], P[j], topY, bandH);
      band(P[i], P[j], baseY, 72);
      if (i === 0) {
        const logo = logoTexture('#43cfe3');
        if (logo) {
          const l = new THREE.Mesh(new THREE.PlaneGeometry(150, 37.5), new THREE.MeshBasicMaterial({ map: logo, transparent: true }));
          l.position.copy(t.position).addScaledVector(t.position.clone().setY(0).normalize(), 3.6);
          l.rotation.y = t.rotation.y;
          this.root.add(l);
        }
      }
      if (i === 2) {
        // the power switch, on the base's left side
        const sw = new THREE.Mesh(new THREE.BoxGeometry(14, 20, 6), mat(0xd0281e, { roughness: 0.4 }));
        const mid = P[2].clone().add(P[0]).multiplyScalar(0.5);
        const o = mid.clone().normalize();
        sw.position.copy(P[0]).lerp(P[2], 0.18).addScaledVector(o, 30);
        sw.position.y = baseY;
        sw.rotation.y = Math.atan2(o.x, o.z);
        this.root.add(sw);
      }
    }
    // the light plate under the top, and the top and the floor
    const tri = new THREE.Shape(P.map((p) => new THREE.Vector2(p.x * 1.12, -p.z * 1.12)));
    const plate = (y: number, depth: number, m: THREE.Material) => {
      const geo = new THREE.ExtrudeGeometry(tri, { depth, bevelEnabled: false });
      geo.rotateX(-Math.PI / 2);
      const s = new THREE.Mesh(geo, m);
      s.position.y = y;
      this.root.add(s);
    };
    plate(topY - bandH / 2 + 2, 3, mat(0xc9cdd3, { roughness: 0.7, metalness: 0.4 }));
    plate(topY + bandH / 2 - 4, 4, black);
    plate(-BASE_H, 4, black);
    // feet
    for (const p of P) {
      const f = new THREE.Mesh(new THREE.CylinderGeometry(16, 18, 10, 20), mat(0x0c0c0e, { roughness: 0.9 }));
      f.position.set(p.x, -BASE_H - 5, p.z);
      this.root.add(f);
    }

    // the touchscreen: on its own, standing on the table in front
    const front = P[0].clone().add(P[1]).multiplyScalar(0.5);
    const screen = new THREE.Group();
    screen.add(new THREE.Mesh(new THREE.BoxGeometry(150, 96, 18), mat(0x0e0f12, { roughness: 0.4 })));
    const ui = canvasTexture(256, 160, (c) => {
      const grd = c.createLinearGradient(0, 0, 256, 160);
      grd.addColorStop(0, '#0a1a2c');
      grd.addColorStop(1, '#050a12');
      c.fillStyle = grd;
      c.fillRect(0, 0, 256, 160);
      c.fillStyle = '#f2f2f2';
      c.font = 'bold 34px "Noto Sans", "Arial Black", sans-serif';
      c.textAlign = 'center';
      c.fillText('FLSUN', 128, 84);
      c.font = '11px sans-serif';
      c.fillStyle = '#9fb3c8';
      c.fillText('BOOTING SYSTEM...', 128, 108);
    });
    const face = new THREE.Mesh(
      new THREE.PlaneGeometry(132, 80),
      ui ? new THREE.MeshBasicMaterial({ map: ui }) : new THREE.MeshBasicMaterial({ color: 0x0a1a2c }),
    );
    face.position.z = 9.2;
    screen.add(face);
    this.screenFaces.push(face);
    screen.position.set(front.x + 60, -BASE_H + 50, front.z + 95);
    screen.rotation.set(-0.22, -0.15, 0);
    this.root.add(screen);
  }

  private buildCabinet(printRadius: number, railR: number,
    mat: (color: number, extra?: Partial<THREE.MeshStandardMaterialParameters>) => THREE.MeshStandardMaterial): void {
    const topH = this.topH;
    // the plan (printer x, y; the front is -y): the front, the clipped
    // corners, the two long sides, the narrow back
    const fy = -(printRadius + 40);
    const fw = railR * Math.cos(Math.PI / 6) + 28;
    const clip = 34;
    const by = railR + 42, bw = 46;
    const plan: [number, number][] = [
      [-fw + clip, fy], [fw - clip, fy], [fw, fy + clip * 1.2], [bw, by], [-bw, by], [-fw, fy + clip * 1.2],
    ];
    // 0: front, 1: right corner, 2: right side, 3: back, 4: left side, 5: left corner
    const kinds = ['glass', 'shell', 'glass', 'shell', 'glass', 'shell'] as const;
    const shape = new THREE.Shape(plan.map(([x, y]) => new THREE.Vector2(x, y)));
    const slab = (h: number, y: number, m: THREE.Material, bevel = 6) => {
      const geo = new THREE.ExtrudeGeometry(shape, { depth: h, bevelEnabled: true, bevelSize: bevel, bevelThickness: 3, bevelSegments: 3 });
      geo.rotateX(-Math.PI / 2);
      const s = new THREE.Mesh(geo, m);
      s.position.y = y;
      return s;
    };
    const shell = mat(T.shell, { roughness: 0.45, metalness: 0.25 });
    const capH = 62;
    const capY = topH - 22;
    this.root.add(slab(T1_PLINTH - T1_FLOOR, T1_FLOOR, shell));
    this.root.add(slab(capH, capY, shell, 8));
    // the floor inside
    const floor = slab(2, T1_PLINTH, mat(T.bedPlate, { roughness: 0.8 }), 0);
    this.root.add(floor);

    // the walls: glass or the black shell, each edge of the plan
    const wallLo = T1_PLINTH, wallHi = capY;
    const wallH = wallHi - wallLo;
    const glass = new THREE.MeshStandardMaterial({
      color: T.glass, transparent: true, opacity: 0.24, roughness: 0.08, metalness: 0.3,
      side: THREE.DoubleSide, depthWrite: false,
    });
    const post = mat(T.shell, { roughness: 0.45, metalness: 0.25 });
    for (let i = 0; i < plan.length; i++) {
      const [x1, y1] = plan[i];
      const [x2, y2] = plan[(i + 1) % plan.length];
      const ax = x1, az = -y1, bx = x2, bz = -y2;
      const len = Math.hypot(bx - ax, bz - az);
      const ang = -Math.atan2(bz - az, bx - ax);
      const mid = new THREE.Vector3((ax + bx) / 2, wallLo + wallH / 2, (az + bz) / 2);
      if (kinds[i] === 'glass') {
        const pane = new THREE.Mesh(new THREE.PlaneGeometry(len - 24, wallH - 16), glass);
        pane.position.copy(mid);
        pane.rotation.y = ang;
        pane.renderOrder = 2;
        this.root.add(pane);
        // the frame round the pane
        const frame = new THREE.Group();
        frame.position.copy(mid);
        frame.rotation.y = ang;
        const fm = mat(T.trim, { roughness: 0.5 });
        for (const yy of [-(wallH / 2) + 6, wallH / 2 - 6]) {
          const bar = new THREE.Mesh(new THREE.BoxGeometry(len, 12, 6), fm);
          bar.position.y = yy;
          frame.add(bar);
        }
        this.root.add(frame);
        if (i === 0) this.buildFront(frame, len, wallH, mat);
      } else {
        // an opaque panel, rounded a little outward
        const panel = new THREE.Mesh(new THREE.BoxGeometry(len, wallH, 8), shell);
        panel.position.copy(mid);
        panel.rotation.y = ang;
        // set it back half its thickness, outward
        const n = new THREE.Vector3(0, 0, 1).applyAxisAngle(new THREE.Vector3(0, 1, 0), ang);
        panel.position.addScaledVector(n, 2);
        this.root.add(panel);
      }
      // a post at each corner
      const p = new THREE.Mesh(new THREE.CylinderGeometry(9, 9, wallH, 16), post);
      p.position.set(ax, wallLo + wallH / 2, az);
      this.root.add(p);
    }

    // feet
    const foot = mat(0x0c0c0e, { roughness: 0.9 });
    for (const [x, y] of [[-fw + 40, fy + 20], [fw - 40, fy + 20], [0, by - 30]]) {
      const f = new THREE.Mesh(new THREE.CylinderGeometry(16, 18, 10, 20), foot);
      f.position.set(x, T1_FLOOR - 4, -y);
      this.root.add(f);
    }

    // the logo on the cap, over the door
    const logo = logoTexture();
    if (logo) {
      const l = new THREE.Mesh(new THREE.PlaneGeometry(150, 37.5), new THREE.MeshBasicMaterial({ map: logo, transparent: true }));
      l.position.set(0, capY + capH / 2 - 6, -fy + 10);
      this.root.add(l);
    }

    // the touchscreen: under the door, standing out, leaning back
    const screen = new THREE.Group();
    screen.add(new THREE.Mesh(new THREE.BoxGeometry(118, 74, 12), mat(0x0e0f12, { roughness: 0.4 })));
    const ui = canvasTexture(256, 160, (c) => {
      c.fillStyle = '#0b0d12';
      c.fillRect(0, 0, 256, 160);
      c.fillStyle = '#16202c';
      c.fillRect(0, 0, 34, 160);
      c.fillStyle = '#2aa7c9';
      for (let i = 0; i < 5; i++) c.fillRect(10, 14 + i * 28, 14, 14);
      c.fillStyle = '#1b2633';
      c.fillRect(44, 14, 96, 92);
      c.fillRect(148, 14, 98, 42);
      c.fillRect(148, 64, 98, 42);
      c.fillRect(44, 116, 202, 32);
      c.fillStyle = '#3fd38a';
      c.beginPath();
      c.arc(92, 60, 26, 0, Math.PI * 2);
      c.fill();
      c.fillStyle = '#cfd6e0';
      c.font = 'bold 15px sans-serif';
      c.fillText('210°', 160, 42);
      c.fillText('60°', 160, 92);
    });
    const face = new THREE.Mesh(
      new THREE.PlaneGeometry(104, 62),
      ui ? new THREE.MeshBasicMaterial({ map: ui }) : new THREE.MeshBasicMaterial({ color: 0x10151c }),
    );
    face.position.z = 6.2;
    screen.add(face);
    this.screenFaces.push(face);
    screen.position.set(0, (T1_FLOOR + T1_PLINTH) / 2 + 6, -fy + 26);
    screen.rotation.x = -0.28;
    this.root.add(screen);
    // its arm into the base
    const arm = new THREE.Mesh(new THREE.BoxGeometry(40, 14, 30), mat(0x0e0f12));
    arm.position.set(0, (T1_FLOOR + T1_PLINTH) / 2, -fy + 12);
    this.root.add(arm);
  }

  // The front door's dotted bands (top and bottom) and its hinge tabs
  private buildFront(frame: THREE.Group, len: number, wallH: number,
    mat: (color: number, extra?: Partial<THREE.MeshStandardMaterialParameters>) => THREE.MeshStandardMaterial): void {
    const dots = canvasTexture(512, 48, (c) => {
      c.clearRect(0, 0, 512, 48);
      for (let row = 0; row < 6; row++)
        for (let x = 4; x < 512; x += 8) {
          c.fillStyle = `rgba(235,238,245,${0.9 - row * 0.13})`;
          c.beginPath();
          c.arc(x + (row % 2) * 4, 4 + row * 8, 2, 0, Math.PI * 2);
          c.fill();
        }
    });
    if (dots) {
      const band = (y: number, flip: boolean) => {
        const m = new THREE.Mesh(
          new THREE.PlaneGeometry(len - 30, 36),
          new THREE.MeshBasicMaterial({ map: dots, transparent: true, depthWrite: false }),
        );
        m.position.set(0, y, 1.5);
        if (flip) m.rotation.z = Math.PI;
        m.renderOrder = 3;
        frame.add(m);
      };
      band(wallH / 2 - 32, false);
      band(-wallH / 2 + 32, true);
    }
    const tab = mat(T.trim, { roughness: 0.5 });
    for (const y of [wallH * 0.3, -wallH * 0.3]) {
      const t = new THREE.Mesh(new THREE.BoxGeometry(8, 40, 8), tab);
      t.position.set(-len / 2 + 14, y, 4);
      frame.add(t);
    }
    const handle = new THREE.Mesh(new THREE.BoxGeometry(8, 60, 10), tab);
    handle.position.set(len / 2 - 14, 0, 5);
    frame.add(handle);
  }

  // The T1's head: the effector, a rounded black body over it with the
  // logo, the hotend under it (the fan blades stay inside, for the scene)
  private buildT1Head(tip: THREE.Mesh,
    mat: (color: number, extra?: Partial<THREE.MeshStandardMaterialParameters>) => THREE.MeshStandardMaterial): void {
    const black = mat(T.head, { roughness: 0.4, metalness: 0.15 });
    const eff = new THREE.Mesh(new THREE.CylinderGeometry(EFFECTOR_R + 6, EFFECTOR_R + 6, 9, 6), black);
    eff.position.y = JOINT_ABOVE;
    eff.rotation.y = Math.PI / 6;
    const body = new THREE.Mesh(new THREE.CapsuleGeometry(24, 30, 6, 20), black);
    body.scale.set(1, 1, 0.8);
    body.position.y = JOINT_ABOVE + 36;
    const logo = logoTexture();
    const badge = new THREE.Mesh(
      new THREE.PlaneGeometry(30, 7.5),
      logo ? new THREE.MeshBasicMaterial({ map: logo, transparent: true, opacity: 0.55 }) : black,
    );
    badge.position.set(0, JOINT_ABOVE + 36, 19.6);
    const shroud = new THREE.Mesh(new THREE.CylinderGeometry(14, 10, JOINT_ABOVE - 8, 24), black);
    shroud.position.y = (JOINT_ABOVE - 8) / 2 + 8;
    const hotend = new THREE.Mesh(new THREE.CylinderGeometry(5, 6, 8, 20), mat(T.hotend, { metalness: 0.7, roughness: 0.3 }));
    hotend.position.y = 7;
    this.fanBlades.position.set(0, JOINT_ABOVE + 36, 0);
    this.fanBlades.scale.setScalar(0.6);
    this.head.add(eff, body, badge, shroud, hotend, tip, this.fanBlades);
  }

  // The V400's head (after FLSUN's photos): the effector with a bright bar
  // across its front, the diamond shroud with chevron vents and "V400" over
  // the hotend fan, the extruder's pancake motor behind it with the tube's
  // fitting on top, a part-cooling duct either side and the heater block
  private buildV400Head(tip: THREE.Mesh,
    mat: (color: number, extra?: Partial<THREE.MeshStandardMaterialParameters>) => THREE.MeshStandardMaterial): void {
    const black = mat(T.head, { roughness: 0.45, metalness: 0.15 });
    const steel = mat(0xdde1e6, { metalness: 0.55, roughness: 0.3 });
    const inside = mat(0x070708, { roughness: 0.9 });
    const behind = mat(0x3b3f46, { roughness: 0.7 });   // what the vents show
    const y0 = JOINT_ABOVE;

    const eff = new THREE.Mesh(new THREE.CylinderGeometry(EFFECTOR_R + 4, EFFECTOR_R + 4, 8, 6), black);
    eff.position.y = y0;
    eff.rotation.y = Math.PI / 6;
    const bar = new THREE.Mesh(new THREE.BoxGeometry(2 * EFFECTOR_R + 18, 6, 7), steel);
    bar.position.set(0, y0 + 1, 8);

    // the shroud: a rounded diamond, its vents cut through, dark inside
    const kite = new THREE.Shape();
    const pts: [number, number][] = [[0, 58], [31, 22], [0, -28], [-31, 22]];
    const r = 0.18;   // how much of each side the rounded corners take
    for (let i = 0; i < 4; i++) {
      const [ax, ay] = pts[i], [bx, by] = pts[(i + 1) % 4], [px, py] = pts[(i + 3) % 4];
      const inX = ax + (px - ax) * r, inY = ay + (py - ay) * r;
      const outX = ax + (bx - ax) * r, outY = ay + (by - ay) * r;
      if (i === 0) kite.moveTo(inX, inY);
      else kite.lineTo(inX, inY);
      kite.quadraticCurveTo(ax, ay, outX, outY);
    }
    kite.closePath();
    const slot = (x1: number, y1: number, x2: number, y2: number, w: number) => {
      const dx = x2 - x1, dy = y2 - y1, l = Math.hypot(dx, dy);
      const nx = (-dy / l) * w / 2, ny = (dx / l) * w / 2;
      const h = new THREE.Path();
      h.moveTo(x1 + nx, y1 + ny);
      h.lineTo(x2 + nx, y2 + ny);
      h.lineTo(x2 - nx, y2 - ny);
      h.lineTo(x1 - nx, y1 - ny);
      h.closePath();
      return h;
    };
    // the chevrons, pointing down to the middle, a slot down the middle
    for (const [top, low, reach] of [[44, 35, 9], [33, 22, 16], [22, 9, 22]] as const) {
      kite.holes.push(slot(-reach, top, -3.5, low, 3.4), slot(3.5, low, reach, top, 3.4));
    }
    kite.holes.push(slot(0, 3, 0, -14, 3));
    const shroud = new THREE.Mesh(new THREE.ExtrudeGeometry(kite, {
      depth: 6, bevelEnabled: true, bevelThickness: 1.5, bevelSize: 1.2, bevelSegments: 2, curveSegments: 6,
    }), black);
    shroud.position.set(0, y0 - 4, 12);
    const back = new THREE.Mesh(new THREE.BoxGeometry(46, 64, 4), behind);
    back.position.set(0, y0 + 20, 10);
    const screw = new THREE.Mesh(new THREE.CylinderGeometry(2.4, 2.4, 1.5, 12), steel);
    screw.rotation.x = Math.PI / 2;
    screw.position.set(0, y0 + 10, 20);
    const label = canvasTexture(256, 96, (c) => {
      c.fillStyle = '#5a5d63';
      c.font = 'bold 64px "Noto Sans", "Arial Black", sans-serif';
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText('V400', 128, 50);
    });
    const name = new THREE.Mesh(new THREE.PlaneGeometry(14, 5.2),
      label ? new THREE.MeshBasicMaterial({ map: label, transparent: true }) : black);
    name.position.set(-13, y0 + 26, 19.7);
    name.rotation.z = -0.62;
    // the hotend fan, seen through the vents
    this.fanBlades.position.set(0, y0 + 20, 9);
    this.fanBlades.scale.setScalar(1.2);

    // the extruder: a pancake motor across the back, its fitting on top
    const motor = new THREE.Group();
    const can = new THREE.Mesh(new THREE.CylinderGeometry(19, 19, 22, 32), black);
    const ring = new THREE.Mesh(new THREE.CylinderGeometry(19.3, 19.3, 3, 32), steel);
    ring.position.y = 6;
    motor.add(can, ring);
    motor.rotation.z = Math.PI / 2;
    motor.position.set(-4, y0 + 34, -8);
    const gearbox = new THREE.Mesh(new THREE.BoxGeometry(22, 30, 14), black);
    gearbox.position.set(8, y0 + 24, 0);
    const fitting = new THREE.Mesh(new THREE.CylinderGeometry(4.5, 4.5, 9, 16), steel);
    fitting.position.set(0, y0 + 61, 0);
    const collet = new THREE.Mesh(new THREE.CylinderGeometry(5.5, 5.5, 2.5, 16), black);
    collet.position.set(0, y0 + 66, 0);

    // the part-cooling ducts, either side, angled in at the nozzle
    const ducts: THREE.Object3D[] = [];
    for (const side of [-1, 1]) {
      const duct = new THREE.Group();
      const shell = new THREE.Mesh(new THREE.BoxGeometry(14, 34, 30), black);
      const mouth = new THREE.Mesh(new THREE.BoxGeometry(10, 2, 22), inside);
      mouth.position.y = -16.6;
      duct.add(shell, mouth);
      duct.position.set(side * 30, y0 - 12, 2);
      duct.rotation.z = side * 0.32;
      ducts.push(duct);
    }

    // under the effector: the heater block in its sock, the hotend's throat
    const throat = new THREE.Mesh(new THREE.CylinderGeometry(4, 5, 16, 20), steel);
    throat.position.y = 18;
    const block = new THREE.Mesh(new THREE.BoxGeometry(16, 10, 14), mat(0x2a2c31, { roughness: 0.8 }));
    block.position.y = 11;
    const neck = new THREE.Mesh(new THREE.CylinderGeometry(3, 3.5, 5, 16), mat(0xd9a441, { metalness: 0.8, roughness: 0.3 }));
    neck.position.y = 7.5;

    this.head.add(eff, bar, back, shroud, screw, name, this.fanBlades, motor, gearbox, fitting, collet,
      ...ducts, throat, block, neck, tip);
  }

  // The T1's hose: from the top, a loop to the side, down into the head
  private updateHose(): void {
    if (!this.hoseMat) return;
    const h = this.head.position;
    if (h.distanceTo(this.hoseAt) < 2) return;
    this.hoseAt.copy(h);
    const top = this.hoseTop;
    const end = new THREE.Vector3(h.x, h.y + JOINT_ABOVE + 66, h.z);
    const drop = top.y - end.y;
    const curve = new THREE.CatmullRomCurve3([
      top,
      new THREE.Vector3(top.x - 40, top.y - drop * 0.25, top.z + 10),
      new THREE.Vector3((top.x + end.x) / 2 - 25, top.y - drop * 0.55, (top.z + end.z) / 2 + 15),
      new THREE.Vector3(end.x, end.y + Math.min(60, drop * 0.2), end.z),
      end,
    ]);
    const geo = new THREE.TubeGeometry(curve, 64, this.hoseR, 10, false);
    if (this.hose) {
      this.hose.geometry.dispose();
      this.hose.geometry = geo;
    } else {
      this.hose = new THREE.Mesh(geo, this.hoseMat);
      this.root.add(this.hose);
    }
  }

  /** The printer's power: its touchscreen dark without it */
  setPowered(on: boolean): void {
    for (const f of this.screenFaces) f.visible = on;
  }

  update(pos: ArrayLike<number>, _dt: number, _printer?: unknown): void {
    const g = this.profile.delta!;
    this.head.position.set(pos[0], pos[2], -pos[1]);
    const h = carriages(g, pos);
    const up = new THREE.Vector3(0, 1, 0);
    for (let i = 0; i < 3; i++) {
      const [tx, ty] = this.towerXY[i];
      const ux = tx / g.radius, uy = ty / g.radius;   // the tower's direction
      const carriageY = h[i] + JOINT_ABOVE;
      this.carriageMeshes[i].position.y = carriageY;
      // the arm pair: side by side across the tower's direction
      for (let k = 0; k < 2; k++) {
        const side = (k ? 1 : -1) * ARM_SPREAD / 2;
        const sx = -uy * side, sy = ux * side;
        const a = new THREE.Vector3(tx + ux * EFFECTOR_R + sx, carriageY, -(ty + uy * EFFECTOR_R + sy));
        const b = new THREE.Vector3(pos[0] + ux * EFFECTOR_R + sx, pos[2] + JOINT_ABOVE, -(pos[1] + uy * EFFECTOR_R + sy));
        const arm = this.arms[i * 2 + k];
        if (this.balls.length) {
          this.balls[(i * 2 + k) * 2].position.copy(a);
          this.balls[(i * 2 + k) * 2 + 1].position.copy(b);
        }
        const d = b.clone().sub(a);
        arm.position.copy(a).addScaledVector(d, 0.5);
        arm.scale.set(1, d.length(), 1);
        arm.quaternion.setFromUnitVectors(up, d.normalize());
      }
    }
    this.updateHose();
  }
}
