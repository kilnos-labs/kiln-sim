// Kiln printer simulator: the page. A simulated printer, its 3D view and
// its touchscreen, on one clock.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

// the fonts ship with the page: no requests to a font service
import '@fontsource/noto-sans/latin-400.css';
import '@fontsource/noto-sans/latin-600.css';
import '@fontsource/noto-sans/latin-700.css';
import '@fontsource/jetbrains-mono/latin-400.css';
import '@fontsource/jetbrains-mono/latin-600.css';
import './style.css';
import './panel/panel.css';
import { Panel, fmtSpeed } from './panel/panel';
import { SimMoonraker } from './sim/moonraker';
import { SimPrinter } from './sim/printer';
import { FLSUN_DELTAS, PROFILES, PrinterProfile } from './sim/profiles';
import { calibrationCube, spiralVase } from './sim/samples';
import { MotorLab, plannedMotion, type MotionSource } from './motor/motorlab';
import { pointAt } from './emu/headpath.js';
import { PrinterScene } from './view/scene';
import type { Transport } from './sim/moonraker';
import { EmulatedPrinter, KlippyTransport, withActiveExtruder } from './emu/emuprinter';
import { EmulatedDelta } from './emu/emudelta';
import { startSession, type Session } from './emu/session';
import { klipperSupported, startKlipperSession, type KlipperSession } from './emu/klippersession';
import { helixSupported } from './helix/helixscreen';
import { ensureIsolated, isolationReloadPending } from './coi';
import { isChristmas } from './xmas/season';
import { showSleigh } from './xmas/sleigh';

const SPEEDS = [1, 5, 20, 100];

function makePrinter(profile: PrinterProfile): SimPrinter {
  const p = new SimPrinter(profile);
  const cx = (Math.max(0, profile.min[0]) + profile.max[0]) / 2;
  const cy = (Math.max(0, profile.min[1]) + profile.max[1]) / 2;
  p.addFile('calibration_cube_20mm.gcode', calibrationCube(cx, cy, 20, 20));
  p.addFile('spiral_vase.gcode', spiralVase(cx, cy, 25, 60));
  p.addFile('quick_cube_10mm.gcode', calibrationCube(cx, cy, 10, 3));
  return p;
}

const params = new URLSearchParams(location.search);
// The page's default: the Creator 5 Pro on Kiln OS's Klipper (?engine=klipper)
// with Kiln's HelixScreen on its touchscreen (?screen=helix). ?engine=sim
// is the simulated printer (the TypeScript engine, any printer), as is a
// ?printer= other than the Creator 5 Pro; ?screen=sim the sim's own
// touchscreen on Klipper
const engineParam = params.get('engine')
  ?? (params.has('printer') && params.get('printer') !== 'creator5pro' ? 'sim' : 'klipper');
const screenParam = params.get('screen') ?? (engineParam === 'klipper' ? 'helix' : 'sim');
// HelixScreen needs shared memory: on a host that doesn't isolate the page,
// isolate it first (a service worker and a reload: src/coi.ts). Until
// that reload neither klippy nor HelixScreen starts (they'd be thrown away,
// and HelixScreen would report it can't run)
const reloading = screenParam === 'helix' && engineParam === 'klipper' && klipperSupported()
  && isolationReloadPending();
if (reloading) void ensureIsolated();
// ?engine=emulated: the Creator 5 Pro's real firmware (stage B, motor
// control) on the emulated board, with klippy in lockstep (src/emu/)
// The kilnos.org build (vite.site.config.ts) has only the simulated
// printer: none of the emulator's files are there
const SITE = import.meta.env.VITE_SITE === '1';
// ?engine=klipper (the default): the Creator 5 Pro on Klipper's own MCU
// code (its three boards in WebAssembly) under Kiln OS's klippy and config,
// in a worker (src/emu/klipper.worker.ts); on any page, in a browser with
// JSPI. Its files (Pyodide, about 4 MB compressed) load only then
const wantKlipper = engineParam === 'klipper';
// its main board's motors: &motors=foc the real motor control (SimpleFOC,
// stage C) on a motor plant, &plant=model on Kiln's own motor model; else
// the demo, Kiln's step glue on ideal motors
const motorsMode: 'demo' | 'foc' = params.get('motors') === 'foc' || params.get('plant') === 'model' ? 'foc' : 'demo';
const motorsLabel = motorsMode === 'demo' ? 'ideal motors (demo)'
  : params.get('plant') === 'model' ? "motor control on Kiln's motor model" : 'motor control on a fast motor model';
const klipperEngine = wantKlipper && klipperSupported();
const emulated = klipperEngine || (!SITE && engineParam === 'emulated');
if (SITE) {
  // a way back to the site
  const home = document.createElement('a');
  home.href = '/';
  home.className = 'site-home';
  home.textContent = 'kilnos.org';
  document.querySelector('header.top')?.prepend(home);
}
// ?engine=emulated&printer=flsunt1 or flsunv400: an FLSun delta on its
// emulated board (kiln-flsun-t1, kiln-flsun-v400)
const deltaProfile = !SITE && engineParam === 'emulated'
  ? FLSUN_DELTAS.find((p) => p.id === params.get('printer')) : undefined;
let profile = emulated
  ? (deltaProfile ?? PROFILES.find((p) => p.id === 'creator5pro')!)
  : PROFILES.find((p) => p.id === params.get('printer')) ?? PROFILES[0];
// the printers the emulated page can boot: the Creator 5 Pro, the deltas
const EMULATED_PROFILES = [PROFILES.find((p) => p.id === 'creator5pro')!, ...FLSUN_DELTAS];
let speed = Number(params.get('speed')) || (emulated ? 1 : 5);
let printer = makePrinter(profile);
const moon = new SimMoonraker(printer);
const emu = emulated && !deltaProfile ? new EmulatedPrinter(profile) : null;
const delta = deltaProfile ? new EmulatedDelta(profile) : null;
const klippy = emulated ? new KlippyTransport() : null;
const transport: Transport = klippy ?? moon;
let session: Session | null = null;
let ksession: KlipperSession | null = null;
let emuStage = '';

const canvas = document.getElementById('view') as HTMLCanvasElement;
const scene = new PrinterScene(canvas);
if (params.has('debug')) (window as unknown as { kilnScene: PrinterScene }).kilnScene = scene; // ?debug: the 3D scene from the console
// ?debug: the printer's 3D model as binary glTF (base64), for a static viewer
if (params.has('debug'))
  (window as unknown as { kilnExportGLB: () => Promise<string> }).kilnExportGLB = async () => {
    const { GLTFExporter } = await import('three/examples/jsm/exporters/GLTFExporter.js');
    const model = (scene as unknown as { model: { root: import('three').Object3D } | null }).model;
    const root = model ? model.root : scene.scene;
    // an InstancedMesh with no instances exports null accessors: leave it out
    const hidden: import('three').Object3D[] = [];
    root.traverse((o) => {
      const im = o as import('three').InstancedMesh;
      if (im.isInstancedMesh && im.count === 0 && o.visible) { o.visible = false; hidden.push(o); }
    });
    const buf = (await new GLTFExporter().parseAsync(root, { binary: true })) as ArrayBuffer;
    for (const o of hidden) o.visible = true;
    let s = '';
    const u = new Uint8Array(buf);
    for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
    return btoa(s);
  };
scene.setPrinter((emu ?? delta) ? ((emu ?? delta) as unknown as SimPrinter) : printer);
// Christmas week (?xmas=1 any day, ?xmas=0 never): snow and lights around the
// printer, and a snowball fight on its touchscreen (below)
const christmas = isChristmas(new Date(), params.get('xmas'));
if (christmas) {
  document.body.classList.add('christmas');
  scene.setChristmas(matchMedia('(prefers-reduced-motion: reduce)').matches);
}
printer.onReset = () => scene.resetPart();

const screenHost = document.getElementById('screen') as HTMLElement;
const panel = new Panel(screenHost, transport, {
  // on Klipper, another printer is the simulated one: a new page; on the
  // emulated boards (QEMU), the printers they boot
  profiles: (klipperEngine ? PROFILES : emulated ? EMULATED_PROFILES : PROFILES).map((p) => ({ id: p.id, name: p.name })),
  profileId: profile.id,
  speeds: SPEEDS,
  speed,
  onProfile(id) {
    if (klipperEngine && id !== profile.id) {
      // ?printer= other than the Creator 5 Pro is the simulated engine; the
      // page's other settings (speed, debug) stay
      const q = new URLSearchParams(location.search);
      for (const k of ['engine', 'screen', 'motors', 'plant']) q.delete(k);
      q.set('printer', id);
      location.search = q.toString();
      return;
    }
    if (!emulated && id === 'creator5pro' && !params.has('engine') && klipperSupported()) {
      // back to the page's default: the Creator 5 Pro on Kiln OS's Klipper
      const q = new URLSearchParams(location.search);
      q.delete('printer');
      location.search = q.toString();
      return;
    }
    // the emulated printers each boot their own board and klippy: reload
    // the page on the new one
    if (emulated) {
      if (id === profile.id) return;
      params.set('printer', id);
      location.search = params.toString();
      return;
    }
    switchProfile(id);
  },
  onSpeed(s) {
    speed = s;
    session?.setSpeed(s);
    ksession?.setSpeed(s);
    rate.reset();
  },
  onFilamentColor(c) {
    scene.setFilamentColor(parseInt(c.slice(1), 16));
  },
});

// the bed cleared: the printer's lines, and the view's part
document.getElementById('clear-bed')?.addEventListener('click', () => {
  if (emu) emu.clearBed();
  else printer.clearBed();
  scene.resetPart();
});

// On Kiln's Klipper the head is where the world puts it, the motion the
// world just recorded; the simulated printer has its planner's
const recordedMotion: MotionSource = {
  when: 'last',
  motion: async (seconds) => {
    const points = ksession ? await ksession.recentMotion(seconds) : null;
    if (!points) {
      if (emuStage.startsWith('klippy exited')) return `The printer isn’t running: ${emuStage}.`;
      return emuStage ? `The printer is still starting (${emuStage}).` : 'The printer didn’t answer.';
    }
    if (points.length < 2 || points[points.length - 1][0] - points[0][0] < 0.2) {
      if (emuStage) return `The printer is still starting (${emuStage}).`;
      return 'The printer hasn’t run long enough yet (or just restarted). Start a print or jog it, or run the test move.';
    }
    const accel = Number(klippy?.statusOf('toolhead')?.max_accel) || 10000;
    return { from: points[0][0], to: points[points.length - 1][0], xy: (t) => pointAt(points, t), accel };
  },
};
// Kiln's motor control (the Creator 5's): not on the deltas' stepper drivers
if (!deltaProfile) new MotorLab(document.querySelector('.screen-col') as HTMLElement, klipperEngine ? recordedMotion : plannedMotion(() => printer));

// A simulated printer: switch in place
function switchProfile(id: string): void {
  profile = PROFILES.find((p) => p.id === id) ?? profile;
  printer = makePrinter(profile);
  printer.onReset = () => scene.resetPart();
  moon.attach(printer);
  scene.setPrinter(printer);
  panel.printerChanged();
  updateTitle();
}

// Another engine, or another emulated printer: each boots its own boards
// and klippy, so the page reloads on it. klipper: the page's default (the
// Creator 5 Pro on Kiln OS's Klipper); sim: the simulated printer; emu: the
// real firmware on emulated boards (QEMU; not in the kilnos.org build)
type Engine = 'klipper' | 'sim' | 'emu';
const engineNow: Engine = klipperEngine ? 'klipper' : emulated ? 'emu' : 'sim';
function openPrinter(engine: Engine, id: string): void {
  if (engine === engineNow && id === profile.id) return;
  const q = new URLSearchParams(location.search);
  for (const k of ['engine', 'printer', 'screen', 'motors', 'plant']) q.delete(k);
  if (engine === 'sim') q.set('engine', 'sim');
  if (engine === 'emu') q.set('engine', 'emulated');
  if (engine !== 'klipper') q.set('printer', id);
  location.search = q.toString();
}

// The printer picker in the top bar: every printer the page can show
const picker = document.getElementById('printer-pick') as HTMLSelectElement;
const KLIPPER_PROFILES = [PROFILES.find((p) => p.id === 'creator5pro')!];
for (const [label, list, engine, suffix] of [
  ['Kiln OS\'s Klipper', klipperSupported() ? KLIPPER_PROFILES : [], 'klipper', ': Kiln OS\'s Klipper'],
  ['Simulated', PROFILES, 'sim', ''],
  ['Emulated firmware', SITE ? [] : EMULATED_PROFILES, 'emu', ': emulated firmware'],
] as const) {
  if (!list.length) continue;
  const group = document.createElement('optgroup');
  group.label = label;
  for (const p of list) {
    const o = document.createElement('option');
    o.value = `${engine}:${p.id}`;
    o.textContent = p.name + suffix;
    group.appendChild(o);
  }
  picker.appendChild(group);
}
picker.addEventListener('change', () => {
  const [engine, id] = picker.value.split(':') as [Engine, string];
  if (engine === 'sim' && engineNow === 'sim') switchProfile(id);
  else openPrinter(engine, id);
});
function updateTitle(): void {
  picker.value = `${engineNow}:${profile.id}`;
}
updateTitle();

// The speed the printer actually runs at: printer time over wall time in
// the last 3 s (the selector's speed is what it aims for)
const rate = (() => {
  let samples: { wall: number; t: number }[] = [];
  return {
    reset() { samples = []; },
    sample(wall: number, t: number): number | null {
      if (samples.length && t < samples[samples.length - 1].t) samples = []; // a restart
      // a gap (the tab hidden: no frames, the default printer's clock
      // stood still) starts over
      if (samples.length && wall - samples[samples.length - 1].wall > 1000) samples = [];
      samples.push({ wall, t });
      while (samples.length > 2 && wall - samples[0].wall > 3000) samples.shift();
      const a = samples[0], b = samples[samples.length - 1];
      return b.wall - a.wall < 900 ? null : ((b.t - a.t) * 1000) / (b.wall - a.wall);
    },
  };
})();
let actual: number | null = null;
function speedText(): string {
  if (actual === null) return `aiming for ${speed}×`;
  return actual < speed * 0.9 ? `${fmtSpeed(actual)} (of ${speed}×)` : `${fmtSpeed(actual)} real time`;
}

// Readout over the 3D view: speed, the CoreXY motors, the clock
const readout = document.getElementById('readout') as HTMLElement;
function updateReadout(): void {
  // (not while the engine starts: its clock isn't running yet)
  actual = emu && emuStage ? (rate.reset(), null) : rate.sample(performance.now(), emu ? emu.time : printer.time);
  panel.speedNow(actual, speed);
  if (emu) return updateEmuReadout(emu);
  if (delta) return updateDeltaReadout(delta);
  const vel = printer.liveVelocity();
  const v = vel.v;
  const vx = v * vel.dir[0];
  const vy = v * vel.dir[1];
  const rd = profile.rotationDistance.ab;
  const stepsPerRev = profile.fullSteps * profile.microsteps;
  const a = (vx + vy) / rd; // rev/s
  const b = (vx - vy) / rd;
  const cap = profile.speedCap;
  const motorMax = Math.max(Math.abs(a), Math.abs(b)) * rd; // belt speed of the faster motor
  const over = cap > 0 && motorMax > cap;
  readout.innerHTML = `
    <div><span>Toolhead</span><b>${v.toFixed(0)} mm/s</b></div>
    <div><span>Motor A</span><b>${a.toFixed(2)} rev/s</b><small>${((Math.abs(a) * stepsPerRev) / 1000).toFixed(1)} kHz</small></div>
    <div><span>Motor B</span><b>${b.toFixed(2)} rev/s</b><small>${((Math.abs(b) * stepsPerRev) / 1000).toFixed(1)} kHz</small></div>
    ${cap > 0 ? `<div class="${over ? 'over' : ''}"><span>Belt, fastest motor</span><b>${motorMax.toFixed(0)} mm/s</b><small>open-loop cap ${cap}</small></div>` : ''}
    <div><span>Printer time</span><b>${printer.time.toFixed(1)} s</b><small>${speedText()}</small></div>`;
}

// The emulated printer's readout: the motors as the emulated chip drives
// them, the printer's clock
function updateEmuReadout(e: EmulatedPrinter): void {
  const st = (klippy as KlippyTransport).statusOf('webhooks');
  const state = emuStage || String(st?.state ?? 'starting');
  const turns = e.angles.map((a) => a / (Math.PI * 2));
  readout.innerHTML = `
    <div><span>Firmware</span><b>${klipperEngine ? "3 MCUs, Klipper's code" : '3 MCUs, emulated'}</b><small>${klipperEngine ? `${state}; ${motorsLabel}` : state}</small></div>
    <div><span>Motor A</span><b>${turns[0].toFixed(3)} rev</b></div>
    <div><span>Motor B</span><b>${turns[1].toFixed(3)} rev</b></div>
    <div><span>Motor Z</span><b>${turns[2].toFixed(3)} rev</b></div>
    <div><span>Printer time</span><b>${e.time.toFixed(1)} s</b><small>${speedText()}</small></div>`;
}

// The emulated delta's readout: the carriages and the nozzle where the
// emulated board's steps put them, the printer's clock
function updateDeltaReadout(d: EmulatedDelta): void {
  const st = (klippy as KlippyTransport).statusOf('webhooks');
  const state = emuStage || String(st?.state ?? 'starting');
  const p = d.livePosition();
  const [a, b, c] = d.carriages;
  readout.innerHTML = `
    <div><span>Firmware</span><b>1 MCU</b><small>${state}</small></div>
    <div><span>Carriage A</span><b>${a.toFixed(1)} mm</b></div>
    <div><span>Carriage B</span><b>${b.toFixed(1)} mm</b></div>
    <div><span>Carriage C</span><b>${c.toFixed(1)} mm</b></div>
    <div><span>Nozzle Z</span><b>${p[2].toFixed(2)} mm</b><small>X ${p[0].toFixed(1)} Y ${p[1].toFixed(1)}</small></div>
    <div><span>Filament</span><b>${d.filament.toFixed(1)} mm</b></div>
    <div><span>Printer time</span><b>${d.time.toFixed(1)} s</b><small>${speed === 1 ? 'real time' : 'as fast as it goes'}</small></div>`;
}

// Drop G-code anywhere on the page. dragleave also fires when the pointer
// crosses into a child element: count enters and leaves, so the highlight
// stays on while a file is anywhere over the page
let dragDepth = 0;
const isFileDrag = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
window.addEventListener('dragenter', (e) => {
  if (!isFileDrag(e)) return;
  dragDepth++;
  document.body.classList.add('dropping');
});
window.addEventListener('dragover', (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
});
window.addEventListener('dragleave', (e) => {
  if (!isFileDrag(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) document.body.classList.remove('dropping');
});
window.addEventListener('drop', async (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dropping');
  const files = Array.from(e.dataTransfer?.files || []);
  const gcode = files.filter((f) => /\.(gcode|gco|g)$/i.test(f.name));
  if (gcode.length < files.length) panel.notify('Only G-code files (.gcode, .gco, .g) can be added');
  for (const f of gcode) await panel.upload(f);
  if (gcode.length) panel.show('print');
});

// Sizes: the canvas fills its box; the screen scales to its column
const stage = document.getElementById('stage') as HTMLElement;
const device = document.getElementById('device') as HTMLElement;
function layout(): void {
  const r = canvas.parentElement!.getBoundingClientRect();
  scene.resize(Math.max(1, r.width), Math.max(1, r.height));
  const col = device.parentElement!;
  const scale = Math.min(1, (col.clientWidth - 32) / 832);
  device.style.setProperty('--scale', String(scale));
  device.style.height = `${(480 + 32) * scale}px`;
}
new ResizeObserver(layout).observe(stage);
layout();

// One clock: the printer, the transport, the view
let last = performance.now();
let publishAt = 0;
function frame(now: number): void {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  let simDt = emu || delta ? 0 : dt * speed;
  if (delta && session) delta.poll(session.board);
  if (emu && session) {
    emu.ingest(session.board.readEvents());
    // the toolhead board's events come from the world (onWorld below)
    session.boards['kiln-c5-heaterboard']?.readEvents(); // drained (klippy reports the temperatures)
  }
  while (simDt > 0) {
    const h = Math.min(0.05, simDt);
    printer.tick(h);
    simDt -= h;
  }
  if (now >= publishAt) {
    if (!emulated) moon.publish();
    updateReadout();
    publishAt = now + 100;
  }
  scene.update(dt);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// for the console and tests
Object.assign(window as unknown as Record<string, unknown>, { sim: { get printer() { return printer; }, moon, scene, panel, emu, delta, klippy } });

// An emulated FLSun delta: its one board and klippy
if (delta && klippy && deltaProfile?.board) {
  startSession({
    ...deltaProfile.board,
    speed,
    onStage: (s) => { emuStage = s; if (s) klippy.console(s, 'response'); },
    onLog: (s) => console.log('[klippy]', s),
    onResponse: (s) => klippy.console(s, s.startsWith('!!') ? 'error' : 'response'),
    onStatus: (st) => { emuStage = ''; klippy.push(st); delta.applyStatus(st); },
    onExit: (r) => { emuStage = `klippy exited (${String(r)})`; },
  }).then((s) => {
    session = s;
    klippy.time = s.time;
    klippy.connect(s.gcode, s.addFile);
  }, (e) => { emuStage = `could not start: ${e}`; });
}

// What the touchscreen shows besides the sim's own panel, once it may
let printerScreen: () => void = () => {};
// Kiln OS's Klipper: the boards, klippy and the printer in a worker
if (klipperEngine && emu && klippy && !reloading) {
  const log = (s: string) => console.log('[klippy]', s);
  ksession = startKlipperSession({
    pyodide: new URL(`${import.meta.env.BASE_URL}pyodide/`, location.href).href,
    speed,
    motors: motorsMode,
    plantModel: params.get('plant') === 'model',
    // (the stage stays up until klippy's first status: its start-up, the
    // boards parked meanwhile, isn't the printer's speed)
    onStage: (s) => { if (s) { emuStage = s; klippy.console(s, 'response'); } },
    onLog: log,
    onResponse: (s) => klippy.console(s, s.startsWith('!!') ? 'error' : 'response'),
    onStatus: (st) => { emuStage = ''; const s = withActiveExtruder(st); klippy.push(s); emu.applyStatus(s); },
    onExit: (r) => { emuStage = `klippy exited (${String(r)})`; },
    onWorld: (w) => {
      emu.angles = w.angles;
      emu.ingestPath(w.path);
      emu.setWorld(w.time, w.position);
      emu.ingestEboard(w.events);
      emu.activeTool = w.tool;
      for (const l of w.log) klippy.console(`world: ${l}`, 'response');
    },
  });
  const cx = (Math.max(0, profile.min[0]) + profile.max[0]) / 2;
  const cy = (Math.max(0, profile.min[1]) + profile.max[1]) / 2;
  let printTime = 0;
  klippy.time = () => (printTime = Math.max(printTime, emu.time));
  klippy.connect(ksession.gcode, ksession.addFile);
  if (screenParam === 'helix') {
    const s = ksession;
    printerScreen = () => void showHelix(s);
  }
  for (const [name, text] of [['quick_cube_10mm.gcode', calibrationCube(cx, cy, 10, 3)],
                              ['calibration_cube_20mm.gcode', calibrationCube(cx, cy, 20, 20)]] as const)
    void klippy.call('server.files.upload', { filename: name, text });
} else if (wantKlipper) {
  // no JSPI here: the simulated printer, and why
  panel.notify("This browser can't run Kiln OS's Klipper and HelixScreen (they need WebAssembly JSPI: Chrome 137 or later, Edge). Showing the simulated printer.");
}

// In Christmas week the game has the touchscreen first (not when the page
// was asked for a certain screen, and not before the isolation reload);
// HelixScreen starts when it ends, so the two never run at once
if (christmas && !params.has('screen') && !reloading) {
  showSleigh({
    host: screenHost,
    note: document.querySelector('.screen-note'),
    onEnd: (failed) => {
      if (failed) panel.notify("The Christmas game didn't start. Here is the printer's screen.");
      printerScreen();
    },
  });
} else printerScreen();

// Kiln's HelixScreen on the touchscreen (the default with the Klipper
// engine; ?screen=sim leaves it out): its canvas takes the bezel; the sim's own panel (speed, printer)
// stays a click away. Fetched only here (src/helix/)
async function showHelix(session: KlipperSession) {
  const ok = helixSupported();
  if (!ok.ok) {
    panel.notify(`HelixScreen can't run on this page: ${ok.why}. Showing the sim's touchscreen.`);
    return;
  }
  const canvas = document.createElement('canvas');
  // SDL 2's Emscripten window is the element "#canvas" (SDL_emscriptenvideo.c,
  // no hint to change it in SDL 2): it hangs its mouse, touch and resize
  // handlers there, so any other id draws but never gets a click
  canvas.id = 'canvas';
  canvas.width = 800;
  canvas.height = 480;
  canvas.tabIndex = 0;
  canvas.className = 'helix-screen';
  canvas.setAttribute('aria-label', "HelixScreen, the printer's touchscreen");
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  const sim = [...screenHost.children] as HTMLElement[];
  screenHost.append(canvas);
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'screen-toggle';
  const show = (helix: boolean) => {
    // (inline display: the panel's own styles would beat the hidden attribute)
    canvas.style.display = helix ? '' : 'none';
    for (const el of sim) el.style.display = helix ? 'none' : '';
    toggle.textContent = helix ? "Show the sim's controls" : 'Show HelixScreen';
    toggle.setAttribute('aria-pressed', String(!helix));
  };
  toggle.addEventListener('click', () => show(canvas.style.display === 'none'));
  const note = document.querySelector('.screen-note');
  note?.replaceWith(toggle);
  show(true);
  const { startHelixScreen } = await import('./helix/helixscreen');
  try {
    await startHelixScreen({
      canvas, session,
      onLog: (l) => console.log('[helix]', l),
      onStage: (st) => { if (st) klippy?.console(st, 'response'); },
    });
  } catch (e) {
    // the sim's touchscreen, and nothing to switch to
    show(false);
    canvas.remove();
    if (note) toggle.replaceWith(note); else toggle.remove();
    panel.notify(`HelixScreen didn't start: ${e}`);
  }
}

// The emulated printer: boot the board and klippy
if (emulated && !klipperEngine && emu && klippy) {
  const log = (s: string) => console.log('[klippy]', s);
  startSession({
    image: '/fw/mainboard-stageb.bin',
    boards: [
      { machine: 'kiln-c5-heaterboard', image: '/fw/heaterboard.bin', path: '/dev/kiln-heater' },
      { machine: 'kiln-c5-eboard', image: '/fw/eboard.bin', path: '/dev/kiln-eboard' },
    ],
    // ?config=kiln: Kiln OS's own Creator 5 config, the tool changer on
    // (home with G28 X Y; Z can't home without a probe on Kiln's firmware)
    config: params.get('config') === 'kiln' ? '/config/c5-kiln-toolchange-live.cfg' : '/config/c5-stage-b.cfg',
    speed,
    onStage: (s) => { emuStage = s; if (s) klippy.console(s, 'response'); },
    onLog: log,
    onResponse: (s) => klippy.console(s, s.startsWith('!!') ? 'error' : 'response'),
    onStatus: (st) => { emuStage = ''; klippy.push(st); emu.applyStatus(st); },
    onExit: (r) => { emuStage = `klippy exited (${String(r)})`; },
    onWorld: (w) => {
      emu.ingestEboard(w.events);
      emu.activeTool = w.tool;
      for (const l of w.log) klippy.console(`world: ${l}`, 'response');
    },
  }).then((s) => {
    session = s;
    s.setSpeed(speed); // a speed picked while the boards booted
    klippy.time = s.time;
    klippy.connect(s.gcode, s.addFile);
  }, (e) => { emuStage = `could not start: ${e}`; });
}
