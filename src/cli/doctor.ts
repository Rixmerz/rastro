// `rastro doctor`: is everything Rastro stands on in place? One line per
// check, and under each one that fails, how to fix it.

import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { assertSocketPathFits, ensurePrivateDir, rastroHome, runtimeDir, sessionPaths } from '../core/paths.ts';
import { RastroError } from '../core/types.ts';
import { call, listSessions } from '../daemon/client.ts';
import { browserEnv, resolveExecutablePath } from '../engine/session.ts';
import { sanitize } from '../format/text.ts';
import { secretList } from '../security/vault.ts';
import { VERSION } from '../version.ts';

export interface Check {
  name: string;
  /** `warn`: something will not work, but most will. */
  state: 'ok' | 'warn' | 'fail';
  detail: string;
  fix?: string;
}

const MIN_NODE = [22, 13] as const;
/** Playwright drives browsers a little older than its own; far older ones lack
 * protocol calls it relies on. */
const MAX_MAJORS_BEHIND = 8;

export function checkNode(version: string): Check {
  const [major = 0, minor = 0] = version.replace(/^v/, '').split('.').map(Number);
  const ok = major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
  return ok ? { name: 'node', state: 'ok', detail: version } : { name: 'node', state: 'fail', detail: `${version} is too old`, fix: `install Node ${MIN_NODE.join('.')} or newer` };
}

export function checkBrowserVersion(reported: string, expected: string): Check {
  const major = Number(/(\d+)\.\d+/.exec(reported)?.[1] ?? NaN);
  const wanted = Number(expected.split('.')[0]);
  const detail = `${sanitize(reported, 80)} (Playwright is made for ${expected})`;
  if (Number.isNaN(major)) return { name: 'browser version', state: 'warn', detail: `unknown: ${sanitize(reported, 80)}` };
  if (major < wanted - MAX_MAJORS_BEHIND) return { name: 'browser version', state: 'warn', detail, fix: 'update the browser: this far apart, some actions fail for no visible reason' };
  return { name: 'browser version', state: 'ok', detail };
}

export function sandboxAdvice(facts: { platform: NodeJS.Platform; root: boolean; apparmor: string | undefined; userns: string | undefined }): string {
  if (facts.root) return 'the browser refuses to start as root with its sandbox on: run Rastro as a normal user';
  if (facts.platform === 'linux' && facts.apparmor === '1') {
    return 'this system forbids the browser its sandbox (AppArmor): install the browser from a package that brings its profile, or allow it with sysctl kernel.apparmor_restrict_unprivileged_userns=0';
  }
  if (facts.platform === 'linux' && facts.userns === '0') return 'this system forbids the browser its sandbox: sysctl kernel.unprivileged_userns_clone=1';
  return 'start that browser by hand once and see what it says';
}

function sysctl(path: string): string | undefined {
  try {
    return readFileSync(`/proc/sys/kernel/${path}`, 'utf8').trim();
  } catch {
    return undefined;
  }
}

function expectedChromium(): string {
  const root = dirname(createRequire(import.meta.url).resolve('playwright-core/package.json'));
  const { browsers } = JSON.parse(readFileSync(join(root, 'browsers.json'), 'utf8')) as { browsers: { name: string; browserVersion?: string }[] };
  return browsers.find((b) => b.name === 'chromium')?.browserVersion ?? '0';
}

async function checkBrowser(): Promise<Check[]> {
  let path: string;
  try {
    path = resolveExecutablePath();
  } catch (err) {
    return [{ name: 'browser', state: 'fail', detail: 'none found', fix: err instanceof RastroError ? err.hint! : '' }];
  }
  if (!existsSync(path)) return [{ name: 'browser', state: 'fail', detail: `${path} does not exist`, fix: 'point $RASTRO_CHROMIUM at the browser, or unset it' }];
  const checks: Check[] = [{ name: 'browser', state: 'ok', detail: path }];
  const profile = mkdtempSync(join(tmpdir(), 'rastro-doctor-'));
  try {
    // The one question that matters, asked the way a session asks it.
    const context = await chromium.launchPersistentContext(profile, { executablePath: path, headless: true, chromiumSandbox: true, args: ['--disable-gpu'], env: browserEnv(), timeout: 30_000 });
    const version = context.browser()?.version() ?? '';
    await context.close();
    checks.push({ name: 'browser starts', state: 'ok', detail: 'with its sandbox on' }, checkBrowserVersion(version, expectedChromium()));
  } catch (err) {
    const facts = { platform: process.platform, root: process.getuid?.() === 0, apparmor: sysctl('apparmor_restrict_unprivileged_userns'), userns: sysctl('unprivileged_userns_clone') };
    const why = err instanceof Error ? err.message : String(err);
    const line = why.split('\n').find((l) => /sandbox|root|error while loading|No such file|FATAL/i.test(l)) ?? why.split('\n')[0]!;
    checks.push({ name: 'browser starts', state: 'fail', detail: sanitize(line.replace(/^[\s-]+/, ''), 200), fix: sandboxAdvice(facts) });
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
  return checks;
}

function checkKeyring(): Check {
  try {
    const names = secretList();
    return { name: 'keyring', state: 'ok', detail: `reachable, ${String(names.length)} stored` };
  } catch (err) {
    return {
      name: 'keyring',
      state: 'warn',
      detail: err instanceof Error ? err.message : String(err),
      fix: `${err instanceof RastroError && err.hint ? err.hint : 'unlock it'}. Only rastro secret and flows with secrets need it`,
    };
  }
}

function checkDirs(session: string): Check[] {
  return [
    { name: 'data', dir: rastroHome() },
    { name: 'runtime', dir: runtimeDir() },
  ].map(({ name, dir }): Check => {
    try {
      ensurePrivateDir(dir);
      accessSync(dir, constants.W_OK);
      if (name === 'runtime') assertSocketPathFits(sessionPaths(session).socket);
      return { name: `${name} directory`, state: 'ok', detail: dir };
    } catch (err) {
      const fix = err instanceof RastroError && err.hint ? err.hint : `make it writable for you, or set ${name === 'data' ? '$RASTRO_HOME' : '$XDG_RUNTIME_DIR'}`;
      return { name: `${name} directory`, state: 'fail', detail: err instanceof Error ? err.message : String(err), fix };
    }
  });
}

function checkDisplay(): Check {
  if (process.platform !== 'linux' || process.env.WAYLAND_DISPLAY || process.env.DISPLAY) return { name: 'display', state: 'ok', detail: 'available' };
  return { name: 'display', state: 'warn', detail: 'none', fix: 'needed only by --headed and record start: run them from a desktop session' };
}

async function checkSessions(): Promise<Check[]> {
  const running = (await listSessions()).filter((s) => s.state !== 'stopped');
  const old: string[] = [];
  for (const s of running) {
    if (s.state !== 'running') continue;
    const { data } = await call(s.session, 'status', {}, { spawn: false, timeoutMs: 2000 }).catch(() => ({ data: {} }));
    const version = (data as { version?: string }).version ?? 'an older one';
    if (version !== VERSION) old.push(`${s.session} (${version})`);
  }
  if (old.length === 0) return [{ name: 'sessions', state: 'ok', detail: `${String(running.length)} running` }];
  return [{ name: 'sessions', state: 'warn', detail: `started by another version: ${old.join(', ')}`, fix: 'rastro -s <name> close, and open them again' }];
}

/** The systems in package.json's `os`; elsewhere it runs only from a clone. */
export function checkPlatform(platform: NodeJS.Platform): Check {
  if (platform === 'linux' || platform === 'darwin') return { name: 'rastro', state: 'ok', detail: `${VERSION} on ${platform} ${process.arch}` };
  return { name: 'rastro', state: 'warn', detail: `${VERSION} on ${platform}: not a supported system, nobody has tested it here`, fix: 'use Linux, the one that is tested' };
}

export async function runDoctor(session: string): Promise<Check[]> {
  return [checkPlatform(process.platform), checkNode(process.version), ...(await checkBrowser()), checkDisplay(), checkKeyring(), ...checkDirs(session), ...(await checkSessions())];
}

const MARK = { ok: '✓', warn: '!', fail: '✗' } as const;

export function formatDoctor(checks: Check[]): string {
  return checks.map((c) => `${MARK[c.state]} ${c.name}: ${c.detail}${c.fix !== undefined ? `\n    ${c.fix}` : ''}`).join('\n');
}

/** Exits non-zero only for what stops Rastro from working at all. */
export function doctorPassed(checks: Check[]): boolean {
  return checks.every((c) => c.state !== 'fail');
}
