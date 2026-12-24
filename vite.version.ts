// The page's version for its top bar (src/main.ts): package.json's, and the
// commit it was built from (git; GITHUB_SHA on a CI checkout without git)
import { execSync } from 'node:child_process';
import fs from 'node:fs';

export function simVersion(): Record<string, string> {
  const version = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
  let commit = (process.env.GITHUB_SHA ?? '').slice(0, 7);
  try {
    commit = execSync('git describe --always --dirty --exclude "*"', { cwd: new URL('.', import.meta.url), stdio: ['ignore', 'pipe', 'ignore'] })
      .toString().trim();
  } catch { /* no git: GITHUB_SHA, or none */ }
  return {
    __SIM_VERSION__: JSON.stringify(version),
    __SIM_COMMIT__: JSON.stringify(commit || 'unknown commit'),
  };
}
