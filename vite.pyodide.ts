// Pyodide for a build without public/ (the kilnos.org build), and for the
// dev server without a staged public/pyodide/ (pyodideDev): its core
// from the pyodide package and the wheels klippy loads (cffi, jinja2 and
// their dependencies) into <outDir>/pyodide/, served from the site itself.
// A wheel not in node_modules/pyodide (loadPackage in Node caches them
// there) is fetched from Pyodide's release on jsDelivr and checked against
// pyodide-lock.json's sha256.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Plugin } from 'vite';

const PKG = path.resolve(__dirname, 'node_modules/pyodide');
const CORE = ['pyodide.mjs', 'pyodide.asm.mjs', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json'];
// klipper.worker.ts's loadPackage; numpy only when a calibration imports it (kiln_shims.py),
// cryptography for the U1 (its tags' keys: filament_protocol)
const WANT = ['cffi', 'jinja2', 'numpy', 'cryptography'];

/** A wheel's bytes: from node_modules/pyodide, else Pyodide's release on
 * jsDelivr (kept in node_modules/pyodide), checked against its sha256 */
async function wheel(file: string, sha256: string): Promise<Buffer> {
  const local = path.join(PKG, file);
  let data: Buffer;
  if (fs.existsSync(local)) {
    data = fs.readFileSync(local);
  } else {
    const version = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8')).version;
    const url = `https://cdn.jsdelivr.net/pyodide/v${version}/full/${file}`;
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url}: ${r.status}`);
    data = Buffer.from(await r.arrayBuffer());
  }
  const got = createHash('sha256').update(data).digest('hex');
  if (got !== sha256) throw new Error(`${file}: sha256 ${got}, pyodide-lock.json has ${sha256}`);
  if (!fs.existsSync(local)) fs.writeFileSync(local, data);
  return data;
}

/**
 * The same files for the dev server, at <base>pyodide/: the page's default
 * engine (Kiln OS's Klipper) runs from a fresh clone with nothing staged.
 * A staged public/pyodide/ (py/stage.sh) is served first, as it is.
 */
export function pyodideDev(): Plugin {
  return {
    name: 'kiln-pyodide-dev',
    apply: 'serve',
    configureServer(server) {
      const base = server.config.base.replace(/\/?$/, '/');
      const lock = JSON.parse(fs.readFileSync(path.join(PKG, 'pyodide-lock.json'), 'utf8'));
      const wheels = new Map<string, string>();
      for (const p of Object.values(lock.packages) as { file_name: string; sha256: string }[]) wheels.set(p.file_name, p.sha256);
      server.middlewares.use(async (req, res, next) => {
        const url = (req.url ?? '').split('?')[0];
        if (!url.startsWith(`${base}pyodide/`)) return next();
        const name = url.slice(base.length + 'pyodide/'.length);
        if (name.includes('/') || fs.existsSync(path.join(server.config.publicDir, 'pyodide', name))) return next();
        try {
          let data: Buffer;
          if (CORE.includes(name)) data = fs.readFileSync(path.join(PKG, name));
          else if (wheels.has(name)) data = await wheel(name, wheels.get(name)!);
          else return next();
          const type = name.endsWith('.wasm') ? 'application/wasm' : name.endsWith('.mjs') ? 'text/javascript'
            : name.endsWith('.json') ? 'application/json' : 'application/octet-stream';
          res.setHeader('Content-Type', type);
          res.end(data);
        } catch (e) {
          res.statusCode = 502;
          res.end(String(e));
        }
      });
    },
  };
}

export function pyodideAssets(): Plugin {
  let outDir = 'dist';
  return {
    name: 'kiln-pyodide-assets',
    apply: 'build',
    configResolved(c) { outDir = path.resolve(c.root, c.build.outDir); },
    async closeBundle() {
      const dest = path.join(outDir, 'pyodide');
      fs.mkdirSync(dest, { recursive: true });
      for (const f of CORE) fs.copyFileSync(path.join(PKG, f), path.join(dest, f));
      const lock = JSON.parse(fs.readFileSync(path.join(PKG, 'pyodide-lock.json'), 'utf8'));
      const need = new Set<string>();
      const add = (n: string) => {
        if (need.has(n)) return;
        need.add(n);
        for (const d of lock.packages[n].depends ?? []) add(d);
      };
      WANT.forEach(add);
      for (const n of need) {
        const { file_name: file, sha256 } = lock.packages[n];
        fs.writeFileSync(path.join(dest, file), await wheel(file, sha256));
      }
    },
  };
}
