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
import { BOARD_PROFILES, PROFILES, PrinterProfile, bedCenter } from './sim/profiles';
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
import { Cards, ICONS, consoleCard } from './cards';
import { testsCard } from './tests';
import { loadPeripherals, peripheralsCard, peripheralsConfig, ifsSetup, readerSetup, vdsSetup, type PeripheralsView, hasCamera } from './peripherals';
import * as power from './power';
import { getLimits, setHost, hostLoadCard } from './hostload';

const SPEEDS = [1, 5, 20, 100];

function makePrinter(profile: PrinterProfile): SimPrinter {
  const p = new SimPrinter(profile);
  const [cx, cy] = bedCenter(profile);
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
// ?engine=emulated&printer=flsunt1, flsunv400 or ad5x: an FLSun delta on
// its emulated board (kiln-flsun-t1, kiln-flsun-v400), the AD5X on its two
// (kiln-ad5x-mainboard, kiln-ad5x-eboard)
const boardProfile = !SITE && engineParam === 'emulated'
  ? BOARD_PROFILES.find((p) => p.id === params.get('printer')) : undefined;
let profile = emulated
  ? (boardProfile ?? PROFILES.find((p) => p.id === 'creator5pro')!)
  : PROFILES.find((p) => p.id === params.get('printer')) ?? PROFILES[0];
// the printers the emulated page can boot: the Creator 5 Pro, the deltas,
// the AD5X
const EMULATED_PROFILES = [PROFILES.find((p) => p.id === 'creator5pro')!, ...BOARD_PROFILES];
let speed = Number(params.get('speed')) || (emulated ? 1 : 5);
let printer = makePrinter(profile);
const moon = new SimMoonraker(printer);
const emu = emulated && !boardProfile ? new EmulatedPrinter(profile) : null;
const delta = boardProfile ? new EmulatedDelta(profile) : null;
const klippy = emulated ? new KlippyTransport() : null;
const transport: Transport = klippy ?? moon;
// the simulation held (the Simulator Settings card): every engine's clock
let paused = false;
// what shows the pace (the settings' buttons), told when it changes
const paceListeners: (() => void)[] = [];
// The printer's power (power.ts): this page's printer, by engine
const powerKey = `${klipperEngine ? 'klipper' : emulated ? 'emu' : 'sim'}:${profile.id}`;
const powerOff = emulated && power.isOff(powerKey);
// back on after a power cut: the disk as the plug left it
const diskReady = emulated && !powerOff && !reloading ? power.takeDisk(powerKey) : Promise.resolve(undefined);
// A real Moonraker and HelixScreen (server/) on this page's server: the
// emulated printers' klippy serves them (self-hosted runs only). Known
// once the server answers: until then (and without one) the page's own
let serverMode = false;
const serverReady: Promise<boolean> = !SITE && emulated && !klipperEngine
  ? fetch('/moonraker/server/info').then((r) => r.ok, () => false) : Promise.resolve(false);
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
    setSpeed(s);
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
// The right column's cards: the screen, klippy's console, the simulator's
// settings, the motor model
const cards = new Cards(document.getElementById('cards') as HTMLElement,
                        document.getElementById('cards-menu-host') as HTMLElement);
const screenCard = cards.add('screen', 'Screen', ICONS.screen);
screenCard.body.append(document.getElementById('device') as HTMLElement,
                       document.querySelector('.screen-note') as HTMLElement);
consoleCard(cards.add('console', 'Console', ICONS.console), transport);
const settingsCard = cards.add('settings', 'Simulator Settings', ICONS.settings);
// Kiln's motor control (the Creator 5's): not on the others' stepper drivers
if (!boardProfile) new MotorLab(cards.add('motor', 'Motor model', ICONS.motor).body, klipperEngine ? recordedMotion : plannedMotion(() => printer));

// The real HelixScreen (server/) on an emulated printer: always on the
// printer (Moonraker on its klippy, each version's screen on Moonraker),
// so switching what the bezel shows (the page's panel or HelixScreen, and
// which version) never touches the printer
const HELIX_VERSIONS = [
  ['kiln', 'Kiln OS (1.2.0-beta.1)'],
  ['dev', 'Dev'],
] as const;
type HelixVersion = (typeof HELIX_VERSIONS)[number][0];
let screenView: 'sim' | 'helix' = 'sim';
let helixVersion: HelixVersion = localStorage.getItem('kiln-sim.helixVersion') === 'dev' ? 'dev' : 'kiln';
let panelSize = { w: 800, h: 480 };
// which of the server's screens is this printer's (/helixscreen/<version>/...)
const helixPanel = profile.helixPanel ?? `${profile.screen.w}x${profile.screen.h}`;
let helixFrame: HTMLIFrameElement | null = null;
const screenNote = document.querySelector('.screen-note') as HTMLElement;
const SIM_NOTE = screenNote.textContent ?? '';
function showScreen(): void {
  const helix = serverMode && screenView === 'helix';
  panelSize = helix ? profile.screen : { w: 800, h: 480 };
  screenHost.style.display = helix ? 'none' : '';
  const bezel = screenHost.parentElement as HTMLElement;
  if (helix) {
    const src = `/helixscreen/${helixVersion}/${helixPanel}/`;
    if (!helixFrame) {
      helixFrame = document.createElement('iframe');
      helixFrame.className = 'helix-frame';
      helixFrame.title = 'HelixScreen';
      bezel.appendChild(helixFrame);
    }
    helixFrame.width = String(panelSize.w);
    helixFrame.height = String(panelSize.h);
    if (helixFrame.getAttribute('src') !== src) helixFrame.src = src;
    helixFrame.style.display = '';
    screenNote.textContent = "The real HelixScreen, on a real Moonraker serving this printer's klippy (server/). ";
    // the same screen on its own, in a window or on another device
    const open = document.createElement('a');
    open.href = src;
    open.target = '_blank';
    open.rel = 'noopener';
    open.textContent = 'Open it in its own window';
    screenNote.append(open, '.');
  } else {
    if (helixFrame) helixFrame.style.display = 'none';
    screenNote.textContent = SIM_NOTE;
  }
  bezel.style.width = `${panelSize.w + 32}px`;
  bezel.style.height = `${panelSize.h + 32}px`;
  screenCard.setStatus(helix ? `HelixScreen, ${HELIX_VERSIONS.find((v) => v[0] === helixVersion)![1]}` : "The sim's screen");
}
const screenSeg = (() => {
  // Sim screen | HelixScreen, in the Screen card's header
  const seg = segment([['sim', 'Sim screen'], ['helix', 'HelixScreen']] as const,
    () => screenView, (v) => {
      screenView = v as 'sim' | 'helix';
      localStorage.setItem('kiln-sim.screen', v);
      showScreen();
      layout();
    }, 'Screen');
  seg.hidden = true;
  screenCard.tools.appendChild(seg);
  return seg;
})();

// A choice of a few, as a row of buttons (the cards' settings)
function segment(options: readonly (readonly [string, string])[], value: () => string, pick: (v: string) => void, label: string): HTMLElement {
  const seg = document.createElement('span');
  seg.className = 'card-seg';
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', label);
  const mark = () => seg.querySelectorAll('button').forEach((b) => {
    const on = b.dataset.v === value();
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  });
  for (const [v, text] of options) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.v = v;
    b.textContent = text;
    b.setAttribute('role', 'radio');
    b.addEventListener('click', () => { pick(v); mark(); });
    seg.appendChild(b);
  }
  mark();
  paceListeners.push(mark);
  return seg;
}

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

// The simulation's pace: the speed it aims for (x real time) and pause,
// for every engine's printer
function applyPace(): void {
  session?.setSpeed(speed);
  ksession?.setSpeed(speed);
  session?.setPaused(paused);
  ksession?.setPaused(paused);
  session?.setHost(chargeHost());
  ksession?.setHost(chargeHost());
  panel.setSpeed(speed);
  rate.reset();
  settingsCard.setStatus(paused ? 'paused' : `${speed}×`);
  paceListeners.forEach((f) => f());
}
function setSpeed(s: number): void {
  speed = s;
  applyPace();
}

// The Simulator Settings card
function settingRow(label: string, control: HTMLElement, note = ''): HTMLElement {
  const row = document.createElement('div');
  row.className = 'set-row';
  const l = document.createElement('span');
  l.className = 'set-label';
  l.textContent = label;
  row.append(l, control);
  if (note) {
    const n = document.createElement('small');
    n.textContent = note;
    row.appendChild(n);
  }
  settingsCard.body.appendChild(row);
  return row;
}
// Kiln OS's own config with ?config=kiln: the deltas' PRINT_START, macros
// and extras (staged from a Kiln OS tree with the FLSun printers, which no
// Kiln OS release has yet: py/stage.sh), the Creator 5's tool changer;
// else the bare hardware config. The AD5X has Kiln OS's config only
const kilnOnly = !!boardProfile?.board?.kilnConfig && boardProfile.board.kilnConfig === boardProfile.board.config;
const kilnConfig = boardProfile
  ? !!boardProfile.board?.kilnConfig && (kilnOnly || params.get('config') === 'kiln')
  : params.get('config') === 'kiln';
// Kiln OS's build for that config: its latest release or a development
// branch (?build=; py/stage.sh). The deltas are on no release yet; the
// AD5X is staged from the release
type KilnBuild = 'release' | 'dev';
const BUILDS_OF: Record<string, KilnBuild[]> = { creator5pro: ['release', 'dev'], flsunt1: ['dev'], flsunv400: ['dev'], ad5x: ['release'] };
const DEFAULT_BUILD: Record<string, KilnBuild> = { creator5pro: 'release', flsunt1: 'dev', flsunv400: 'dev', ad5x: 'release' };
const kilnBuild: KilnBuild = (() => {
  const want = params.get('build') as KilnBuild | null;
  const has = BUILDS_OF[profile.id] ?? ['release'];
  return want && has.includes(want) ? want : DEFAULT_BUILD[profile.id] ?? has[0];
})();
{
  settingRow('Speed', segment(SPEEDS.map((v) => [String(v), `${v}×`] as const),
    () => String(speed), (v) => setSpeed(Number(v)), 'Simulation speed'),
    emulated ? "What the printer's time aims for against the wall clock (it runs as fast as it can when it can't)" : '');
  {
    const row = settingRow('HelixScreen', segment(HELIX_VERSIONS, () => helixVersion, (v) => {
      helixVersion = v as HelixVersion;
      localStorage.setItem('kiln-sim.helixVersion', v);
      showScreen();
      layout();
    }, 'HelixScreen version'), 'Every version runs all the time: switching changes only what the screen shows');
    row.hidden = true;
    // the server answered: its screen, and the choices for it
    void serverReady.then((on) => {
      if (!on || powerOff) return;
      serverMode = true;
      row.hidden = false;
      screenSeg.hidden = false;
      screenView = localStorage.getItem('kiln-sim.screen') === 'sim' ? 'sim' : 'helix';
      paceListeners.forEach((f) => f());
      showScreen();
      layout();
      void hostLimits();
      // the screens keep the owner's time zone (this server's is UTC)
      void fetch('/kiln-limits/timezone', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tz: Intl.DateTimeFormat().resolvedOptions().timeZone }),
      }).catch(() => undefined);
    });
  }
  if (emulated && !klipperEngine && !kilnOnly && (!boardProfile || boardProfile.board?.kilnConfig)) {
    settingRow('Printer config', segment([['kiln', 'Kiln OS'], ['stock', 'Bare hardware']] as const,
      () => (kilnConfig ? 'kiln' : 'stock'), (v) => {
        if ((v === 'kiln') === kilnConfig) return;
        const state = String((klippy as KlippyTransport).statusOf('print_stats')?.state ?? '');
        if ((state === 'printing' || state === 'paused')
            && !confirm('A print is running. Changing the config restarts the printer and ends it. Change it?')) return;
        if (v === 'kiln') params.set('config', 'kiln'); else params.delete('config');
        location.search = params.toString();
      }, 'Printer config'), "Kiln OS's own config (PRINT_START, macros, extras) or the bare hardware one. Changing it restarts the printer");
  }
  if (emulated && !klipperEngine && kilnConfig) {
    // Kiln OS's release or a development branch (py/stage.sh: builds.json)
    const row = settingRow('Kiln OS build', segment([['release', 'Release'], ['dev', 'Dev']] as const,
      () => kilnBuild, (v) => {
        if (v === kilnBuild || !(BUILDS_OF[profile.id] ?? []).includes(v as KilnBuild)) return;
        const state = String((klippy as KlippyTransport).statusOf('print_stats')?.state ?? '');
        if ((state === 'printing' || state === 'paused')
            && !confirm('A print is running. Changing the build restarts the printer and ends it. Change it?')) return;
        if (v === DEFAULT_BUILD[profile.id]) params.delete('build'); else params.set('build', v);
        location.search = params.toString();
      }, 'Kiln OS build'), '');
    const note = row.querySelector('small') ?? row.appendChild(document.createElement('small'));
    const seg = row.querySelector('.card-seg') as HTMLElement;
    void fetch(`${import.meta.env.BASE_URL}klippy/builds.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null)
      .then((b: Record<string, { name: string; commit: string }> | null) => {
        for (const btn of seg.querySelectorAll<HTMLButtonElement>('button')) {
          const v = btn.dataset.v as KilnBuild;
          const ok = (BUILDS_OF[profile.id] ?? []).includes(v);
          btn.disabled = !ok;
          if (b?.[v]) btn.textContent = `${v === 'dev' ? 'Dev' : 'Release'} (${b[v].name})`;
          btn.title = ok ? (b?.[v]?.commit ? `Kiln OS ${b[v].name}, ${b[v].commit}` : '')
            : v === 'dev' ? `The ${profile.name} is staged from the release only`
              : `No Kiln OS release has the ${profile.name} yet`;
        }
        const name = (v: KilnBuild) => b?.[v]?.name ?? v;
        note.textContent = (BUILDS_OF[profile.id] ?? []).join() === 'release'
          ? `Kiln OS's latest release (${name('release')}): its config, extras and firmware`
          : (BUILDS_OF[profile.id] ?? []).includes('release')
          ? `Kiln OS's latest release (${name('release')}) or the development branch (${name('dev')}): its config and extras. Changing it restarts the printer`
          : `No Kiln OS release has the ${profile.name} yet: the development branch (${name('dev')}). Release comes with the first one that does`;
      });
  }
  settingsCard.setStatus(`${speed}×`);
}

// The version in the top bar: the page's, and the build's commit
{
  const v = document.getElementById('sim-version') as HTMLElement;
  v.textContent = `v${__SIM_VERSION__}`;
  v.title = `Kiln printer simulator ${__SIM_VERSION__}, ${__SIM_COMMIT__}`;
}

// The printer's host on server/'s containers (server/limits.py): its CPU
// and memory limits on Moonraker and HelixScreen, as slow and as small as
// on the printer, so what strains the printer strains them here; and the
// Host load card. Live: nothing restarts
const HOST_NAMES: Record<string, string> = { t1: 'T1 host', v400: 'V400 host' };
// The printer's host (the Simulator Settings card), on or off for the
// printer on the page (the hosts measured: the T1's and the V400's): on,
// klippy's work is charged to the printer's clock at that host's speed
// (kiln_lockstep.py), and with server/ Moonraker's and HelixScreen's CPU
// and memory are limited to it (server/limits.py). Off: this machine's
// speed, no limits. Kept per printer
const ownHost: string | null = ({ flsunt1: 't1', flsunv400: 'v400' } as Record<string, string>)[profile.id] ?? null;
const hostKey = `kiln-sim.host.${profile.id}`;
let printerHost = ownHost && localStorage.getItem(hostKey) === 'on' ? ownHost : 'off';
let limitsOn = false;
let klippyLoad: { here: number; host: number; at: number } | null = null;
const chargeHost = () => (printerHost === 'off' ? null : printerHost);
function pickHost(v: string): void {
  printerHost = v === 'on' && ownHost ? ownHost : 'off';
  localStorage.setItem(hostKey, printerHost === 'off' ? 'off' : 'on');
  session?.setHost(chargeHost());
  ksession?.setHost(chargeHost());
  if (limitsOn) setHost(printerHost).catch((e) => panel.notify(`Couldn't limit the containers: ${e}`));
  paceListeners.forEach((f) => f());
}
const loadCard = emulated ? cards.add('hostload', 'Host load', ICONS.load) : null;
// The Tests card (tests.ts): tests in this page, so the 3D view, the
// console and HelixScreen show them; on server/'s Moonraker
if (emulated && !klipperEngine) {
  const testCard = cards.add('tests', 'Tests', ICONS.tests);
  const page = { printer: powerKey, powerOff, kilnConfig, cut: pullThePlug, plugIn: plugBackIn, center: bedCenter(profile) };
  if (powerOff) testsCard(testCard, page);
  else void serverReady.then((on) => {
    if (on) testsCard(testCard, page);
    else testCard.body.textContent = 'The tests print through server/\'s Moonraker (server/README.md): it isn\'t running.';
  });
}
if (loadCard) {
  hostLoadCard(loadCard, {
    klippy: () => (klippyLoad && performance.now() - klippyLoad.at < 5000 ? klippyLoad : null),
    containers: () => limitsOn,
    helixContainer: () => `kiln-sim-helix-${helixVersion}-${helixPanel}`,
    hostName: () => HOST_NAMES[printerHost] ?? 'Off',
    charged: () => printerHost !== 'off',
    // the printer's host, on or off: the card's header (live: nothing restarts)
    host: ownHost ? {
      name: HOST_NAMES[ownHost],
      on: () => printerHost !== 'off',
      set: (on) => pickHost(on ? 'on' : 'off'),
    } : null,
  });
}
async function hostLimits(): Promise<void> {
  const lim = await getLimits();
  if (!lim) return;
  limitsOn = true;
  // the page's host, on the containers too
  if (lim.host !== printerHost) setHost(printerHost).catch((e) => panel.notify(`Couldn't limit the containers: ${e}`));
}

// The pause button (top bar, by the power button): holds the whole printer
// still (on an emulated printer the boards wait on klippy, so the firmware,
// klippy and its clock all stop)
{
  const btn = document.getElementById('sim-pause') as HTMLButtonElement;
  const PAUSE = '<path d="M9 5v14M15 5v14"/>';
  const PLAY = '<path d="M8 5l11 7-11 7z"/>';
  const mark = () => {
    btn.querySelector('svg')!.innerHTML = paused ? PLAY : PAUSE;
    btn.classList.toggle('on', paused);
    btn.setAttribute('aria-pressed', String(paused));
    btn.title = paused ? 'Resume the simulation' : 'Pause the simulation: the whole printer holds still';
  };
  btn.hidden = powerOff;
  btn.addEventListener('click', () => { paused = !paused; applyPace(); });
  paceListeners.push(mark);
  mark();
}

// The power button's actions (also the Tests card's): the plug pulled
// (the printer stopped dead, its disk kept, the page reloads unplugged) and
// plugged back in (the page reloads, the printer boots on that disk)
async function pullThePlug(): Promise<void> {
  const s = session ?? ksession;
  if (!s) throw new Error('the printer is still starting: nothing to unplug yet');
  (document.getElementById('power') as HTMLButtonElement).disabled = true;
  const files = await s.powerOff();
  await power.pullPlug(powerKey, files);
  // with server/, its host goes down too: Moonraker and the screens
  if (serverMode) await hostPower(false);
  location.reload();
}
async function plugBackIn(): Promise<void> {
  power.plugIn(powerKey);
  // the host back up first (HelixScreen boots), so the page finds it
  if (await hostPower(true)) {
    for (let i = 0; i < 60; i++) {
      try { if ((await fetch('/moonraker/server/info', { cache: 'no-store' })).ok) break; } catch { /* still starting */ }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  location.reload();
}
// server/'s containers on or off (limits.py: /power); false without it
async function hostPower(on: boolean): Promise<boolean> {
  if (SITE || !emulated || klipperEngine) return false;
  try {
    return (await fetch('/kiln-limits/power', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on }),
    })).ok;
  } catch {
    return false;
  }
}

// The power button (power.ts): pull the plug on the printer, the
// firmware and klippy stopped dead mid-move, its disk as it was; plug it
// back in and it boots on that disk (Kiln's power-loss recovery)
{
  const btn = document.getElementById('power') as HTMLButtonElement;
  btn.hidden = !emulated;
  const mark = (on: boolean) => {
    btn.classList.toggle('off', !on);
    btn.setAttribute('aria-pressed', String(on));
    btn.title = on ? 'Power: pull the plug (a power cut: no shutdown; the files on its disk stay)' : 'Power: plug the printer back in';
  };
  mark(!powerOff);
  btn.addEventListener('click', async () => {
    if (powerOff) {
      btn.disabled = true;
      void plugBackIn();
      return;
    }
    if (!(session ?? ksession)) { panel.notify('The printer is still starting: nothing to unplug yet.'); return; }
    if (!confirm('Pull the plug? The printer stops dead, as in a power cut. The files on its disk stay for when it comes back on.')) return;
    await pullThePlug();
  });
  if (powerOff) {
    // no printer: a dark screen, and the way back on
    emuStage = 'no power';
    const bezel = screenHost.parentElement as HTMLElement;
    bezel.classList.add('unpowered');
    scene.setPowered(false);
    const on = document.createElement('button');
    on.type = 'button';
    on.className = 'power-on';
    on.textContent = 'Plug it back in';
    on.addEventListener('click', () => btn.click());
    const since = power.offSince(powerKey);
    const note = document.createElement('p');
    note.className = 'power-note';
    note.textContent = `Unplugged${since ? ` at ${new Date(since).toLocaleTimeString()}` : ''}. Its disk is kept for when it comes back on.`;
    bezel.append(note, on);
    screenCard.setStatus('no power');
  }
}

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
  if (powerOff) return 'no power';
  if (paused) return 'paused';
  if (actual === null) return `aiming for ${speed}×`;
  return actual < speed * 0.9 ? `${fmtSpeed(actual)} (of ${speed}×)` : `${fmtSpeed(actual)} real time`;
}

// Readout over the 3D view: speed, the CoreXY motors, the clock
const readout = document.getElementById('readout') as HTMLElement;
function updateReadout(): void {
  // (not while the engine starts: its clock isn't running yet)
  const dev = emu ?? delta;
  actual = (dev && emuStage) || paused ? (rate.reset(), null) : rate.sample(performance.now(), dev ? dev.time : printer.time);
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
// emulated board's steps put them, the printer's clock; the AD5X's: its
// head and bed
function updateDeltaReadout(d: EmulatedDelta): void {
  const st = (klippy as KlippyTransport).statusOf('webhooks');
  const state = emuStage || String(st?.state ?? 'starting');
  const p = d.livePosition();
  const [a, b, c] = d.carriages;
  if (profile.kinematics === 'corexy') {
    readout.innerHTML = `
    <div><span>Firmware</span><b>${1 + (profile.board?.boards?.length ?? 0)} MCUs, emulated</b><small>${state}</small></div>
    <div><span>Head</span><b>X ${p[0].toFixed(1)} Y ${p[1].toFixed(1)}</b></div>
    <div><span>Bed Z</span><b>${p[2].toFixed(2)} mm</b></div>
    <div><span>Filament</span><b>${d.filament.toFixed(1)} mm</b></div>
    <div><span>Printer time</span><b>${d.time.toFixed(1)} s</b><small>${speedText()}</small></div>`;
    return;
  }
  readout.innerHTML = `
    <div><span>Firmware</span><b>1 MCU</b><small>${state}</small></div>
    <div><span>Carriage A</span><b>${a.toFixed(1)} mm</b></div>
    <div><span>Carriage B</span><b>${b.toFixed(1)} mm</b></div>
    <div><span>Carriage C</span><b>${c.toFixed(1)} mm</b></div>
    <div><span>Nozzle Z</span><b>${p[2].toFixed(2)} mm</b><small>X ${p[0].toFixed(1)} Y ${p[1].toFixed(1)}</small></div>
    <div><span>Filament</span><b>${d.filament.toFixed(1)} mm</b></div>
    <div><span>Printer time</span><b>${d.time.toFixed(1)} s</b><small>${speedText()}</small></div>`;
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
  const scale = Math.min(1, (col.clientWidth - 32) / (panelSize.w + 32));
  device.style.setProperty('--scale', String(scale));
  device.style.width = `${(panelSize.w + 32) * scale}px`;
  device.style.height = `${(panelSize.h + 32) * scale}px`;
}
new ResizeObserver(layout).observe(stage);
showScreen();
layout();

// One clock: the printer, the transport, the view
let last = performance.now();
let publishAt = 0;
function frame(now: number): void {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  let simDt = emu || delta || paused ? 0 : dt * speed;
  if (delta && session) delta.poll(session.board, session.boards['kiln-ad5x-eboard']);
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

// The Peripherals card: the hardware plugged into the printer's host. On
// the emulated deltas and AD5X, and on the emulated Creator 5 with Kiln OS's config
const periph = (delta && boardProfile?.board) || (!delta && emulated && !klipperEngine && kilnConfig)
  ? loadPeripherals(profile.id) : null;
let periphView: PeripheralsView | null = null;
if (periph) {
  periphView = peripheralsCard(cards.add('peripherals', 'Peripherals', ICONS.peripherals), periph, {
    printer: profile.id,
    kilnConfig,
    canRestart: () => {
      const state = String((klippy as KlippyTransport).statusOf('print_stats')?.state ?? '');
      return !(state === 'printing' || state === 'paused')
        || confirm('A print is running. This restarts the printer and ends it. Go on?');
    },
    plug: (on) => session?.plugReader(on),
    setTag: (tag) => session?.setTag(tag),
    setWeight: (grams) => session?.setWeight(grams),
    setCamera: (on) => { session?.setCamera(on); cameraFeed(on); },
    plugVds: (on) => session?.plugVds(on),
    setVdsFault: (chamber, fault) => session?.setVdsFault(chamber, fault),
    setVdsRoom: (rh) => session?.setVdsRoom(rh),
    setVdsRate: (rate) => session?.setVdsRate(rate),
    plugIfs: (on) => session?.plugIfs(on),
    setIfsPower: (on) => session?.setIfsPower(on),
    setIfsSpool: (lane, on) => session?.setIfsSpool(lane, on),
    server: serverReady,
  });
  void serverReady.then((on) => { if (on && !powerOff && hasCamera(profile.id)) cameraFeed(periph.camera); });
}

// The USB camera's picture: the chamber from the 3D view, 640x480 JPEG
// frames to server/'s camera (camera.py: ustreamer's /webcam/ in
// Moonraker's network), at 5 a second while it is plugged in
let cameraTimer = 0;
let cameraGen = 0; // a frame in flight from an older feed starts no timer
function cameraFeed(on: boolean): void {
  void fetch('/kiln-camera/plug', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ on }) }).catch(() => undefined);
  clearTimeout(cameraTimer);
  const gen = ++cameraGen;
  if (!on) return;
  const W = 640, H = 480;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  // 5 frames a second while someone watches (camera.py's answer), else
  // one every 5 s: the chamber's render is the page's dearest work after
  // the boards
  let watched = true;
  const next = () => { if (gen === cameraGen) cameraTimer = window.setTimeout(shoot, watched ? 200 : 5000); };
  const shoot = () => {
    if (document.hidden) return next();
    ctx.putImageData(new ImageData(scene.chamberFrame(W, H), W, H), 0, 0);
    canvas.toBlob((jpeg) => {
      if (!jpeg) return next();
      fetch('/kiln-camera/frame', { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: jpeg })
        // 200: camera.py says; 204: an older camera.py (no word: watched);
        // anything else, or no answer, means no camera server (it goes
        // when Moonraker's container restarts): no one can be watching,
        // so the slow rate until it answers again
        .then(async (r) => { watched = r.status === 204 || (r.status === 200 && (await r.json()).watched !== false); })
        .catch(() => { watched = false; }).finally(next);
    }, 'image/jpeg', 0.75);
  };
  shoot();
}

// An emulated FLSun delta or AD5X: its boards and klippy
if (delta && klippy && boardProfile?.board && !powerOff) {
  const board = boardProfile.board;
  void (async () => {
    const [disk, bridge] = await Promise.all([diskReady, serverReady]);
    startSession({
      ...board,
      // Kiln OS's own config (its PRINT_START and macros) with ?config=kiln
      config: kilnConfig && board.kilnConfig ? board.kilnConfig : board.config,
      speed,
      disk,
      bridge, // a real Moonraker and HelixScreen on this klippy (server/)
      printerName: `${boardProfile.name} (sim)`,
      peripherals: periph ? {
        cfg: peripheralsConfig(periph, profile.id, kilnConfig),
        reader: readerSetup(periph),
        camera: periph.camera,
        vds: vdsSetup(periph, profile.id),
        ifs: ifsSetup(periph, profile.id),
      } : undefined,
      onVds: (v) => periphView?.vds(v),
      onIfs: (lanes, head) => { periphView?.ifs(lanes, head); scene.setLanes(lanes); },
      onStage: (s) => { emuStage = s; if (s) klippy.console(s, 'response'); },
      onKlippyLoad: (here, host) => { klippyLoad = { here, host, at: performance.now() }; },
      onLog: (s) => console.log('[klippy]', s),
      onResponse: (s) => klippy.console(s, s.startsWith('!!') ? 'error' : 'response'),
      onStatus: (st) => { emuStage = ''; klippy.push(st); delta.applyStatus(st); },
      onExit: (r) => { emuStage = `klippy exited (${String(r)})`; },
    }).then((s) => {
      session = s;
      applyPace();
      klippy.time = s.time;
      klippy.connect(s.gcode, s.addFile);
    }, (e) => { emuStage = `could not start: ${e}`; });
  })();
}

// What the touchscreen shows besides the sim's own panel, once it may
let printerScreen: () => void = () => {};
// (klippy starts after the disk is ready, so its screen may be set after
// it was asked for: then it shows as soon as it is)
let printerScreenDue = false;
const showPrinterScreen = () => { printerScreenDue = true; printerScreen(); };
// Kiln OS's Klipper: the boards, klippy and the printer in a worker
if (klipperEngine && emu && klippy && !reloading && !powerOff) {
  void (async () => {
    const disk = await diskReady;
    const log = (s: string) => console.log('[klippy]', s);
    ksession = startKlipperSession({
      pyodide: new URL(`${import.meta.env.BASE_URL}pyodide/`, location.href).href,
      speed,
      disk,
      motors: motorsMode,
      plantModel: params.get('plant') === 'model',
      // (the stage stays up until klippy's first status: its start-up, the
      // boards parked meanwhile, isn't the printer's speed)
      onStage: (s) => { if (s) { emuStage = s; klippy.console(s, 'response'); } },
      onKlippyLoad: (here, host) => { klippyLoad = { here, host, at: performance.now() }; },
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
    const [cx, cy] = bedCenter(profile);
    let printTime = 0;
    klippy.time = () => (printTime = Math.max(printTime, emu.time));
    klippy.connect(ksession.gcode, ksession.addFile);
    if (screenParam === 'helix') {
      const s = ksession;
      printerScreen = () => void showHelix(s);
      if (printerScreenDue) printerScreen();
    }
    for (const [name, text] of [['quick_cube_10mm.gcode', calibrationCube(cx, cy, 10, 3)],
                                ['calibration_cube_20mm.gcode', calibrationCube(cx, cy, 20, 20)]] as const)
      void klippy.call('server.files.upload', { filename: name, text });
  })();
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
      showPrinterScreen();
    },
  });
} else showPrinterScreen();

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
if (emulated && !klipperEngine && emu && klippy && !powerOff) {
  void (async () => {
    const [disk, bridge] = await Promise.all([diskReady, serverReady]);
    const log = (s: string) => console.log('[klippy]', s);
    startSession({
      image: '/fw/mainboard-stageb.bin',
      boards: [
        { machine: 'kiln-c5-heaterboard', image: '/fw/heaterboard.bin', path: '/dev/kiln-heater' },
        { machine: 'kiln-c5-eboard', image: '/fw/eboard.bin', path: '/dev/kiln-eboard' },
      ],
      // ?config=kiln: Kiln OS's own Creator 5 config, the tool changer on
      // (home with G28 X Y; Z can't home without a probe on Kiln's firmware)
      config: kilnConfig ? `/config/${kilnBuild === 'dev' ? 'dev/' : ''}c5-kiln-toolchange-live.cfg` : '/config/c5-stage-b.cfg',
      speed,
      disk,
      bridge,
      printerName: `${profile.name} (sim)`,
      peripherals: periph ? { cfg: peripheralsConfig(periph, profile.id, kilnConfig), reader: readerSetup(periph),
                              vds: vdsSetup(periph, profile.id) } : undefined,
      onVds: (v) => periphView?.vds(v),
      onStage: (s) => { emuStage = s; if (s) klippy.console(s, 'response'); },
      onKlippyLoad: (here, host) => { klippyLoad = { here, host, at: performance.now() }; },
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
      applyPace(); // a speed picked (or a pause) while the boards booted
      klippy.time = s.time;
      klippy.connect(s.gcode, s.addFile);
    }, (e) => { emuStage = `could not start: ${e}`; });
  })();
}
