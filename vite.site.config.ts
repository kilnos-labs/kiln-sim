import { defineConfig } from 'vite';
import { resolve } from 'node:path';
import { pyodideAssets } from './vite.pyodide';
import { sleigh } from './vite.sleigh';
import { simVersion } from './vite.version';
import fs from 'node:fs';
import path from 'node:path';

// The simulator as kilnos.org serves it, at /sim/: by default Kiln OS's
// klippy on Klipper's own MCU code (src/emu/klipper.worker.ts) with Kiln's
// HelixScreen, which needs cross-origin isolation (GitHub Pages can't set
// the headers: a service worker does, src/coi.ts); ?engine=sim the
// simulated printer. Not the QEMU emulator (no firmware images or QEMU from
// public/). Pyodide is copied in at /sim/pyodide/ (vite.pyodide.ts),
// fetched only by the Klipper engine.
// `npm run build:site` makes dist-site/.
//
// SIM_BASE=/sim-next/: the review build of the development branch
// (kilnos.org/sim-next/, before a release goes to /sim/): kept out of
// search engines, its title marked
const base = process.env.SIM_BASE || '/sim/';
const preview = base !== '/sim/';
export default defineConfig({
  base,
  publicDir: false,
  // the QEMU emulator's session is swapped for a stub (src/site/no-emu.ts)
  resolve: {
    alias: [{ find: /^\.\/emu\/session$/, replacement: resolve(__dirname, 'src/site/no-emu.ts') }],
  },
  plugins: [
    pyodideAssets(),
    sleigh(),
    {
      // the service worker for cross-origin isolation (src/coi.ts) at the
      // base, and HelixScreen's build (public/helix/: py/stage_helix.sh, or
      // the release helix/RELEASE names) when it's there
      name: 'kiln-sim-site-files',
      apply: 'build',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'coi-sw.js', source: fs.readFileSync(path.resolve(__dirname, 'src/site/coi-sw.js'), 'utf8') });
      },
      closeBundle() {
        const from = path.resolve(__dirname, 'public/helix');
        if (fs.existsSync(path.join(from, 'helix-screen.wasm')))
          fs.cpSync(from, path.resolve(__dirname, 'dist-site/helix'), { recursive: true });
      },
    },
    {
      name: 'kiln-sim-preview',
      transformIndexHtml: (html) => preview
        ? html.replace('<head>', '<head>\n    <meta name="robots" content="noindex, nofollow">')
          .replace(/<title>(.*?)<\/title>/, '<title>$1 (preview)</title>')
        : html,
    },
  ],
  worker: { format: 'es' },
  define: { 'import.meta.env.VITE_SITE': JSON.stringify('1'), ...simVersion() },
  build: {
    outDir: 'dist-site',
    emptyOutDir: true,
    rollupOptions: { input: { main: resolve(__dirname, 'index.html') } },
  },
});
