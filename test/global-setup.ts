// State every test file starts from: a throwaway home, a stand-in keyring and
// the browser Rastro itself would find. Without it a run would read the
// person's own sessions and keyring, or skip whatever this machine lacks.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveExecutablePath } from '../src/engine/session.ts';

export default function setup(): () => void {
  const root = mkdtempSync(join(tmpdir(), 'rt-'));
  const dirs = { RASTRO_HOME: 'home', XDG_RUNTIME_DIR: 'run', XDG_CONFIG_HOME: 'config', XDG_DATA_HOME: 'data', RASTRO_TEST_KEYRING: 'keyring', TMPDIR: 'tmp' };
  for (const [name, dir] of Object.entries(dirs)) {
    mkdirSync(join(root, dir), { mode: 0o700 });
    process.env[name] = join(root, dir);
  }
  process.env.RASTRO_SECRET_TOOL = new URL('./bin/secret-tool', import.meta.url).pathname;
  process.env.RASTRO_CHROMIUM = resolveExecutablePath();
  return () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
