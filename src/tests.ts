// The Tests card: tests that run in this page, on its printer, so the 3D
// view, the console and HelixScreen all show them as they go (server/'s
// Moonraker: the page's own). A test that pulls the plug carries on after
// the reload: where it is waits in localStorage. ?test=<id> starts one.
//
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { Card } from './cards';

const KEY = 'kiln-sim.test';

export interface TestPage {
  printer: string;          // the page's printer (engine and printer)
  powerOff: boolean;        // this page came up unplugged
  kilnConfig: boolean;      // the printer runs Kiln OS's config (PRINT_START ...)
  cut(): Promise<void>;     // pull the plug (the page reloads)
  plugIn(): void;           // the power back (the page reloads)
  center: [number, number]; // the bed's middle, where the square goes
}

interface Run {
  id: string;
  printer: string;
  step: string;
  since: number;            // the step's start (ms)
  data: Record<string, number | string>;
  log: string[];
  result?: 'passed' | 'failed' | 'stopped';
}

interface Step {
  // what the step does; returns the next step, or null to wait (it runs
  // again in 2 s), or throws to fail
  run(r: Run): Promise<string | null>;
  timeout: number;          // s
}

interface Test { id: string; name: string; about: string; first: string; steps: Record<string, Step> }
// what a test needs that the page's printer may not have (null: it can run)
const KILN_ONLY = "Needs Kiln OS's config (Simulator Settings: Printer config)";
const unable = (page: TestPage): string | null => (page.kilnConfig ? null : KILN_ONLY);

const M = '/moonraker';
async function mr<T = any>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(M + path, init);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error?.message ?? `${r.status} ${r.statusText}`);
  return j.result as T;
}
const query = (objects: string) => mr(`/printer/objects/query?${objects}`).then((r) => r.status);
// a G-code script: Moonraker answers when it has run, which for a long
// macro is minutes; a step goes on without waiting, errors reach the log
function gcode(script: string, log: (s: string) => void): void {
  mr(`/printer/gcode/script?script=${encodeURIComponent(script)}`).catch((e) => log(`${script.split(' ')[0]}: ${e.message}`));
}
async function klippyReady(): Promise<boolean> {
  try { return (await mr<{ state: string }>('/printer/info')).state === 'ready'; } catch { return false; }
}

// A small print: a 20 mm square, a few walls, layer by layer, with what
// slicers put in (the object for Kiln's print-area mesh, the layer count)
function squareGcode(layers: number, [cx, cy]: [number, number]): string {
  const h = 0.2, w = 0.45, size = 20, walls = 3;
  const at = (x: number, y: number) => `X${+(cx + x).toFixed(3)} Y${+(cy + y).toFixed(3)}`;
  const e = (len: number) => (len * h * w / (Math.PI * 0.875 * 0.875)).toFixed(5);
  const out = [
    '; kiln-sim test: a 20 mm square',
    `; total layer number: ${layers}`,
    `; max_z_height: ${(layers * h).toFixed(2)}`,
    `EXCLUDE_OBJECT_DEFINE NAME=square CENTER=${cx},${cy} POLYGON=${JSON.stringify([[-10, -10], [10, -10], [10, 10], [-10, 10], [-10, -10]].map(([x, y]) => [cx + x, cy + y]))}`,
    'PRINT_START BED=35 EXTRUDER=210 MATERIAL=PLA',
    `SET_PRINT_STATS_INFO TOTAL_LAYER=${layers}`,
    'M83',
  ];
  for (let l = 1; l <= layers; l++) {
    const z = (l * h).toFixed(2);
    out.push(';LAYER_CHANGE', `;Z:${z}`, `G1 Z${z} F600`, `SET_PRINT_STATS_INFO CURRENT_LAYER=${l}`, 'EXCLUDE_OBJECT_START NAME=square');
    for (let k = 0; k < walls; k++) {
      const s = size / 2 - k * w;
      out.push(`G1 ${at(-s, -s)} F6000`);
      for (const [x, y] of [[s, -s], [s, s], [-s, s], [-s, -s]])
        out.push(`G1 ${at(x, y)} E${e(2 * s)} F2400`);
    }
    out.push('EXCLUDE_OBJECT_END NAME=square');
  }
  out.push('PRINT_END', '');
  return out.join('\n');
}

async function upload(name: string, text: string): Promise<void> {
  const form = new FormData();
  form.append('file', new Blob([text], { type: 'text/plain' }), name);
  form.append('print', 'true');
  const r = await fetch(`${M}/server/files/upload`, { method: 'POST', body: form });
  if (!r.ok) throw new Error(`upload: ${r.status} ${await r.text()}`);
}

const printing = async () => {
  const s = (await query('print_stats=state,info')).print_stats;
  return { state: s.state as string, layer: (s.info?.current_layer ?? 0) as number };
};

function tests(page: TestPage): Test[] {
  return [{
    id: 'print',
    name: 'Print a test square',
    about: 'Sends a 10-layer square to Moonraker as a slicer would, prints it through PRINT_START to the end.',
    first: 'upload',
    steps: {
      upload: { timeout: 60, async run(r) {
        if (!(await klippyReady())) return null;
        await upload('kiln_sim_test.gcode', squareGcode(10, page.center));
        r.log.push('Uploaded kiln_sim_test.gcode, printing');
        return 'done';
      } },
      done: { timeout: 3600, async run(r) {
        const p = await printing();
        if (p.state === 'complete') { r.log.push('The print completed'); return 'passed'; }
        if (p.state === 'error' || p.state === 'cancelled') throw new Error(`the print ended: ${p.state}`);
        r.data.layer = p.layer;
        return null;
      } },
    },
  }, {
    id: 'power-resume',
    name: 'Power cut and resume',
    about: 'Prints a square, pulls the plug in its 3rd layer, plugs it back in and resumes it with RESUME_INTERRUPTED CONFIRM=1; passes when the print goes on past that layer.',
    first: 'upload',
    steps: {
      upload: { timeout: 60, async run(r) {
        if (!(await klippyReady())) return null;
        await upload('kiln_sim_power_test.gcode', squareGcode(8, page.center));
        r.log.push('Uploaded kiln_sim_power_test.gcode, printing');
        return 'layer';
      } },
      layer: { timeout: 3600, async run(r) {
        const p = await printing();
        if (p.state === 'error' || p.state === 'cancelled' || p.state === 'complete') throw new Error(`the print ended before the cut: ${p.state}`);
        if (p.state !== 'printing' || p.layer < 3) return null;
        r.data.cutLayer = p.layer;
        r.log.push(`Layer ${p.layer}: pulling the plug`);
        return 'cut';
      } },
      cut: { timeout: 60, async run(r) {
        // the next step saved first: the page reloads, unplugged
        Object.assign(r, { step: 'off', since: Date.now() });
        save(r);
        await page.cut();
        return null;
      } },
      off: { timeout: 120, async run(r) {
        if (!page.powerOff) throw new Error("the page came back powered: the plug wasn't pulled");
        if (Date.now() - r.since < 4000) return null;
        r.log.push('Unplugged; plugging it back in');
        return 'plug';
      } },
      plug: { timeout: 30, async run(r) {
        Object.assign(r, { step: 'boot', since: Date.now() });
        save(r);
        page.plugIn();               // the page reloads, powered
        return null;
      } },
      boot: { timeout: 600, async run(r) {
        if (page.powerOff) return null;
        if (!(await klippyReady())) return null;
        const s = await query('kiln_resume&t1_power_loss').catch(() => ({} as Record<string, any>));
        const kr = s.kiln_resume, plr = s.t1_power_loss;
        const saved = kr ? kr.available : plr?.interrupted;
        if (!saved) throw new Error('klippy is up, but Kiln found no interrupted print');
        r.log.push(kr ? `Kiln saved ${kr.file} at Z ${Number(kr.z).toFixed(2)}` : `Kiln saved ${plr.checkpoint.file_path} at layer ${plr.checkpoint.current_layer}`);
        r.log.push('RESUME_INTERRUPTED CONFIRM=1');
        gcode(kr ? 'RESUME_INTERRUPTED CONFIRM=1' : 'RESUME_INTERRUPTED', (m) => r.log.push(m));
        return 'resumed';
      } },
      resumed: { timeout: 1800, async run(r) {
        const p = await printing();
        if (p.state === 'error') throw new Error('the resumed print failed (the console has why)');
        if (p.state === 'complete' || (p.state === 'printing' && p.layer > Number(r.data.cutLayer))) {
          r.log.push(p.state === 'complete' ? 'The resumed print completed' : `Printing again, layer ${p.layer}`);
          return 'passed';
        }
        return null;
      } },
    },
  }];
}

function load(): Run | null {
  try { return JSON.parse(localStorage.getItem(KEY) ?? 'null'); } catch { return null; }
}
function save(r: Run | null): void {
  if (r) localStorage.setItem(KEY, JSON.stringify(r));
  else localStorage.removeItem(KEY);
}

export function testsCard(card: Card, page: TestPage): void {
  const all = tests(page);
  const list = document.createElement('div');
  list.className = 'tests-list';
  const log = document.createElement('ol');
  log.className = 'tests-log';
  card.body.append(list, log);
  let timer = 0;

  const show = (r: Run | null) => {
    log.replaceChildren(...(r?.log ?? []).map((t) => Object.assign(document.createElement('li'), { textContent: t })));
    if (r?.result) {
      const li = document.createElement('li');
      li.className = `tests-${r.result}`;
      li.textContent = r.result === 'passed' ? 'PASSED' : r.result === 'stopped' ? 'Stopped' : 'FAILED';
      log.append(li);
    }
    log.scrollTop = log.scrollHeight;
    const running = !!r && !r.result;
    for (const b of list.querySelectorAll<HTMLButtonElement>('button[data-test]')) b.disabled = running || !!unable(page);
    stop.hidden = !running;
    card.setStatus(!r ? '' : r.result ? `${all.find((t) => t.id === r.id)?.name}: ${r.result}` : `${all.find((t) => t.id === r.id)?.name}: ${r.step}`);
  };

  const finish = (r: Run, result: Run['result'], why?: string) => {
    if (why) r.log.push(why);
    r.result = result;
    save(r);
    show(r);
    clearTimeout(timer);
  };

  const tick = async () => {
    const r = load();
    if (!r || r.result || r.printer !== page.printer) return;
    const test = all.find((t) => t.id === r.id);
    const step = test?.steps[r.step];
    if (!test || !step) { finish(r, 'failed', `unknown step ${r.step}`); return; }
    try {
      if (Date.now() - r.since > step.timeout * 1000) throw new Error(`${r.step}: no progress in ${step.timeout} s`);
      const next = await step.run(r);
      const now = load();
      if (!now || now.result) return;          // stopped meanwhile
      if (next === 'passed') { finish(r, 'passed'); return; }
      if (next) { r.step = next; r.since = Date.now(); }
      save(r);
      show(r);
    } catch (e) {
      finish(r, 'failed', `${r.step}: ${(e as Error).message}`);
      return;
    }
    timer = window.setTimeout(tick, 2000);
  };

  const start = (id: string) => {
    const test = all.find((t) => t.id === id);
    if (!test) return;
    const r: Run = { id, printer: page.printer, step: test.first, since: Date.now(), data: {}, log: [`${test.name}, ${new Date().toLocaleTimeString()}`] };
    save(r);
    show(r);
    clearTimeout(timer);
    void tick();
  };

  for (const t of all) {
    const row = document.createElement('div');
    row.className = 'tests-row';
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.test = t.id;
    b.textContent = 'Run';
    b.disabled = !!unable(page);
    b.title = unable(page) ?? '';
    b.addEventListener('click', () => start(t.id));
    const text = document.createElement('div');
    text.innerHTML = '<strong></strong><p></p>';
    (text.querySelector('strong') as HTMLElement).textContent = t.name;
    (text.querySelector('p') as HTMLElement).textContent = unable(page) ? `${t.about} ${unable(page)}.` : t.about;
    row.append(b, text);
    list.append(row);
  }
  const stop = document.createElement('button');
  stop.type = 'button';
  stop.className = 'tests-stop';
  stop.textContent = 'Stop the test';
  stop.addEventListener('click', () => {
    const r = load();
    if (r && !r.result) finish(r, 'stopped');
  });
  list.append(stop);

  // a test this page was in the middle of (a reload: the plug), or ?test=
  const r = load();
  show(r && r.printer === page.printer ? r : null);
  const asked = new URLSearchParams(location.search).get('test');
  if (r && !r.result && r.printer === page.printer) void tick();
  else if (asked && all.some((t) => t.id === asked) && !unable(page)) {
    const u = new URL(location.href);
    u.searchParams.delete('test');
    history.replaceState(null, '', u);       // a reload doesn't start it again
    start(asked);
  }
}
