// Executes a spec `flow export --playwright` wrote. `@playwright/test` is not
// installed here, so the file imports a minimal stand-in for it: what is
// proved is that the generated code loads and does what the flow does.

import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveExecutablePath } from '../../src/engine/session.ts';

export async function runSpec(dir: string, code: string, env: Record<string, string> = {}, timeoutMs = 5000): Promise<{ ok: boolean; output: string }> {
  const folder = mkdtempSync(join(dir, 'spec-'));
  const shim = join(folder, 'node_modules', '@playwright', 'test');
  mkdirSync(shim, { recursive: true });
  writeFileSync(join(shim, 'package.json'), '{"name":"@playwright/test","type":"module","exports":"./index.js"}');
  copyFileSync(new URL('./playwright-test-shim.js', import.meta.url), join(shim, 'index.js'));
  writeFileSync(join(folder, 'package.json'), '{"type":"module"}');
  const file = join(folder, 'flow.spec.ts');
  writeFileSync(file, code);
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', file], {
    env: { ...process.env, SHIM_RESOLVE_FROM: import.meta.filename, SHIM_CHROMIUM: resolveExecutablePath(), SHIM_TIMEOUT_MS: String(timeoutMs), ...env },
  });
  let output = '';
  child.stdout.on('data', (c: Buffer) => { output += c.toString(); });
  child.stderr.on('data', (c: Buffer) => { output += c.toString(); });
  const code_ = await new Promise<number | null>((resolve) => child.on('close', resolve));
  return { ok: code_ === 0, output };
}
