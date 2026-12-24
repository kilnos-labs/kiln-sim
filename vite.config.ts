/// <reference types="vitest/config" />
import { defineConfig, configDefaults } from 'vitest/config';
import { resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { pyodideDev } from './vite.pyodide';
import { sleigh } from './vite.sleigh';
import { simVersion } from './vite.version';

// The emulator page runs QEMU compiled to wasm on threads over shared
// memory, so the pages must be cross-origin isolated (SharedArrayBuffer).
// "credentialless" keeps the Google Fonts stylesheet loading.
const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
};

// The real HelixScreen (server/): each panel size's shared screen and the
// bridge that gives Moonraker this page's klippy, on the page's own origin.
// Host passes through: HelixScreen's touch checks need it (an IP, Origin
// matching Host). The screens are framed in this cross-origin-isolated
// page, so they carry its embedder policy too.
// server/'s ports: the page's stack (docker-compose.yml's defaults), or
// another's from its env file (KS_ENV=server/test.env: the tests' own, so
// a test never takes the page's printer)
const stack: Record<string, string> = {};
if (process.env.KS_ENV && existsSync(process.env.KS_ENV))
  for (const line of readFileSync(process.env.KS_ENV, 'utf8').split('\n')) {
    const m = /^\s*(KS_\w+)=(\S*)/.exec(line);
    if (m) stack[m[1]] = m[2];
  }
const port = (name: string, dflt: number) => Number(process.env[name] ?? stack[name] ?? dflt);

const helixScreen = (at: string, port: number) => ({
  target: `http://127.0.0.1:${port}`,
  rewrite: (p: string) => p.replace(at.slice(0, -1), ''),
  configure: (proxy: { on(e: 'proxyRes', f: (r: { headers: Record<string, string> }) => void): void }) => {
    proxy.on('proxyRes', (r) => { Object.assign(r.headers, isolation); });
  },
});
const server = {
  // /helixscreen/<version>/<w>x<h>/, and a printer's own (the AD5X's,
  // profiles.ts helixPanel) at /helixscreen/<version>/<printer>/
  // (server/docker-compose.yml's ports)
  ...Object.fromEntries(([['kiln', 7130, 7137], ['dev', 7133, 7138]] as const).flatMap(([ver, base, ad5x]) =>
    ([['480x272', base], ['1024x600', base + 1], ['800x480', base + 2], ['ad5x', ad5x]] as const).map(([panel, dflt]) => {
      const at = `/helixscreen/${ver}/${panel}/`;
      const name = `KS_HELIX_${ver.toUpperCase()}_${panel.toUpperCase()}`;
      return [at, helixScreen(at, port(name, dflt))];
    }))),
  '/kiln-bridge/': { target: `ws://127.0.0.1:${port('KS_BRIDGE', 7127)}`, ws: true },
  // the printer's host on the containers: limits and load (server/limits.py)
  '/kiln-camera/': { target: `http://127.0.0.1:${port('KS_CAMERA', 7129)}`, rewrite: (p: string) => p.replace(/^\/kiln-camera/, '') },
  '/kiln-limits/': { target: `http://127.0.0.1:${port('KS_LIMITS', 7128)}`, rewrite: (p: string) => p.replace(/^\/kiln-limits/, '') },
  // its Moonraker's HTTP API: the G-code files (the worker's uploads, a
  // print's file)
  '/moonraker/': { target: `http://127.0.0.1:${port('KS_MOONRAKER', 7125)}`, rewrite: (p: string) => p.replace(/^\/moonraker/, '') },
};

export default defineConfig({
  define: simVersion(),
  // Pyodide for the Klipper engine without a staged public/pyodide/
  plugins: [pyodideDev(), sleigh()],
  server: { headers: isolation, proxy: server },
  preview: { headers: isolation },
  // the workers import modules (the boards, Pyodide) at run time
  worker: { format: 'es' },
  // build/ holds other projects' checkouts (helix/build.sh: HelixScreen's,
  // with tests of its own)
  test: { exclude: [...configDefaults.exclude, 'build/**'] },
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        emu: resolve(__dirname, 'emu.html'),
      },
    },
  },
});
