#!/usr/bin/env node
// Packs the package, installs it in an empty folder the way a user would, and
// opens a local page with the installed command. Catches what the suite cannot:
// a file missing from `files`, a dependency declared as dev, a Node too old.
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'rastro-smoke-'));
const run = promisify(execFile);
const state = Object.fromEntries(['RASTRO_HOME', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'].map((name) => [name, join(work, name.toLowerCase())]));
for (const dir of Object.values(state)) mkdirSync(dir, { mode: 0o700 });
const env = { ...process.env, ...state };

const server = createServer((_req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end('<!doctype html><title>Smoke</title><h1>It works</h1><button>Press me</button>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

const app = join(work, 'app');
mkdirSync(app);
let bin;
try {
  execFileSync('npm', ['pack', '--pack-destination', work], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
  const tarball = readdirSync(work).find((name) => name.endsWith('.tgz'));
  writeFileSync(join(app, 'package.json'), '{"private":true}');
  execFileSync('npm', ['install', '--no-audit', '--no-fund', join(work, tarball)], { cwd: app, stdio: 'inherit' });

  bin = join(app, 'node_modules', '.bin', 'rastro');
  const rastro = async (...args) => (await run(bin, args, { env, cwd: app })).stdout.trim();
  console.log(await rastro('--version'));
  console.log(await rastro('open', `http://127.0.0.1:${server.address().port}/`));
  const view = await rastro('view');
  console.log(view);
  if (!view.includes('«Press me»')) throw new Error('the installed command did not show the button');
} finally {
  if (bin !== undefined) await run(bin, ['close'], { env, cwd: app }).catch(() => {});
  server.close();
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log('package smoke test passed');
