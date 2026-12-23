// `--copy`: the person's browser stays open on its profile and the session
// works on a copy. The person is a real browser, started here on a profile of
// its own; what matters is that it notices nothing.

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { chromium, type Browser } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { removeTree } from '../src/core/remove-tree.ts';
import { ensurePrivateDir, sessionPaths } from '../src/core/paths.ts';
import { sweepProfileCopies } from '../src/core/profile-copy.ts';
import { KNOWN_BROWSERS, saveBinding } from '../src/core/profiles.ts';
import { runGc } from '../src/cli/clean.ts';
import { purgeSession } from '../src/store/retention.ts';
import { createEngine } from '../src/engine/engine.ts';
import { resolveExecutablePath } from '../src/engine/session.ts';
import type { MinimalView } from '../src/perception/view.ts';
import { startAgentSite, type AgentSite } from './fixtures/agent-site.ts';

const BIN = new URL('../bin/rastro.js', import.meta.url).pathname;

let home: string;
let userData: string;
let site: AgentSite;
let child: ChildProcess | undefined;
let person: Browser | undefined;
let engine: Awaited<ReturnType<typeof createEngine>> | undefined;
let seq = 0;

async function until(what: string, done: () => boolean): Promise<void> {
  const giveUp = Date.now() + 30_000;
  while (!done()) {
    if (Date.now() > giveUp) throw new Error(`gave up waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function startPerson(): Promise<Browser> {
  const address = join(userData, 'DevToolsActivePort');
  rmSync(address, { force: true });
  child = spawn(resolveExecutablePath(), ['--headless=new', '--disable-gpu', '--remote-debugging-port=0', `--user-data-dir=${userData}`, '--no-first-run', '--disable-background-networking', '--disable-component-update', 'about:blank'], { stdio: 'ignore', detached: true });
  await until('the browser', () => existsSync(address) && readFileSync(address, 'utf8').includes('/devtools/'));
  person = await chromium.connectOverCDP(`http://127.0.0.1:${readFileSync(address, 'utf8').split('\n')[0]!}`, { noDefaults: true });
  return person;
}

/** As a person closes it, so that everything reaches the disk. */
async function quitPerson(): Promise<void> {
  const running = child!;
  const exited = new Promise((resolve) => running.once('exit', resolve));
  await (await person!.newBrowserCDPSession()).send('Browser.close').catch(() => undefined);
  await exited;
  child = undefined;
  await until('the lock to go', () => lstatSync(join(userData, 'SingletonLock'), { throwIfNoEntry: false }) === undefined);
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'rastro-copy-'));
  process.env.RASTRO_HOME = join(home, 'rastro');
  process.env.XDG_CONFIG_HOME = join(home, 'config');
  userData = join(home, 'config', 'chromium');
  mkdirSync(userData, { recursive: true });
  KNOWN_BROWSERS.find((b) => b.id === 'chromium')!.executables.unshift(resolveExecutablePath());
  site = await startAgentSite();

  const page = (await startPerson()).contexts()[0]!.pages()[0]!;
  await page.goto(`${site.url}/writer`);
  await page.evaluate(() => {
    document.cookie = 'login=ada; max-age=86400; path=/';
    localStorage.setItem('token', 'kept');
  });
  await quitPerson();
  // Their browser opens a page at start, and that page writes on its own.
  const file = join(userData, 'Default', 'Preferences');
  const prefs = JSON.parse(readFileSync(file, 'utf8')) as Record<string, object>;
  prefs.session = { ...prefs.session, restore_on_startup: 4, startup_urls: [`${site.url}/popup`] };
  writeFileSync(file, JSON.stringify(prefs));
}, 90_000);

beforeEach(() => {
  site.seen.length = 0;
});

afterEach(async () => {
  await engine?.shutdown();
  engine = undefined;
  if (child !== undefined) await quitPerson();
}, 60_000);

afterAll(async () => {
  await site.close();
  removeTree(home);
});

async function openCopy(params: Record<string, unknown> = {}): Promise<{ text: string; root: string }> {
  const name = `copy-${String(++seq)}`;
  engine = await createEngine(name);
  const { text } = await engine.open({ profile: 'chromium', copy: true, url: `${site.url}/writer`, ...params });
  return { text, root: sessionPaths(name).root };
}

const copiesIn = (root: string): string[] => readdirSync(root).filter((f) => /copy/.test(f));

/** Every file with its content and dates. */
function fingerprint(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort().map((f) => {
    const st = lstatSync(join(dir, f));
    const content = st.isFile() ? createHash('sha256').update(readFileSync(join(dir, f))).digest('hex') : st.isSymbolicLink() ? readlinkSync(join(dir, f)) : 'dir';
    return `${f} ${String(st.mode)} ${String(st.mtimeMs)} ${content}`;
  });
}

test('starts with their logins while their browser stays open, and holds its writes', async () => {
  const theirs = (await startPerson()).contexts()[0]!.pages()[0]!;
  await theirs.goto(`${site.url}/writer?theirs`);
  const lock = readlinkSync(join(userData, 'SingletonLock'));
  site.seen.length = 0;

  const { text } = await openCopy();
  expect(text).toMatch(/^profile: a copy of Chromium.*deleted on close · writes blocked everywhere · 1 saved cookies/);
  expect(site.seen.find((r) => r.path === '/writer')?.headers.cookie).toBe('login=ada');
  expect((await engine!.eval({ expr: "localStorage.getItem('token')" })).text).toContain('kept');

  const view = (await engine!.view({ find: 'Save' })).data as MinimalView;
  const save = view.regions.flatMap((r) => r.items).find((i) => i.name === 'Save')!;
  expect((await engine!.act({ ref: save.ref, kind: 'click' })).text).toMatch(/blocked/);
  // Neither that write nor the ones of the page their browser starts with.
  expect(site.writes()).toEqual([]);
  expect(site.seen.filter((r) => r.path === '/popup')).toEqual([]);

  await engine!.shutdown();
  engine = undefined;
  expect(readlinkSync(join(userData, 'SingletonLock'))).toBe(lock);
  expect(await theirs.evaluate(() => location.search)).toBe('?theirs');
}, 90_000);

test('the original is only read, and the copy is private and leaves with the session', async () => {
  const profile = join(userData, 'Default');
  // Held by a live process, as their open browser would.
  symlinkSync(`${hostname()}-${String(process.pid)}`, join(userData, 'SingletonLock'));
  const leaveBehind = ['Sessions', 'Service Worker', 'Extensions', 'Local Extension Settings', 'Code Cache', 'GCM Store'];
  for (const dir of leaveBehind) {
    mkdirSync(join(profile, dir), { recursive: true });
    writeFileSync(join(profile, dir, 'planted'), 'x');
  }
  mkdirSync(join(home, 'documents'));
  symlinkSync(join(home, 'documents'), join(profile, 'elsewhere'));
  try {
    const before = fingerprint(userData);
    const { root } = await openCopy();
    const copy = join(root, copiesIn(root).find((f) => !f.endsWith('.json'))!);
    expect(statSync(copy).mode & 0o777).toBe(0o700);
    expect(statSync(join(copy, 'Default', 'Preferences')).mode & 0o077).toBe(0);
    for (const dir of leaveBehind) expect(existsSync(join(copy, 'Default', dir, 'planted')), dir).toBe(false);
    expect(existsSync(join(copy, 'Default', 'elsewhere'))).toBe(false);

    await engine!.shutdown();
    engine = undefined;
    expect(copiesIn(root)).toEqual([]);
    expect(fingerprint(userData)).toEqual(before);
  } finally {
    rmSync(join(userData, 'SingletonLock'));
    rmSync(join(profile, 'elsewhere'));
  }
}, 90_000);

test('a restart of the browser goes on with the same copy', async () => {
  await openCopy();
  await engine!.eval({ expr: "document.cookie = 'mine=1; max-age=86400; path=/'" });
  await engine!.open({ settings: { locale: 'es-CL' } });
  site.seen.length = 0;
  await engine!.goto({ url: `${site.url}/writer` });
  expect(site.seen[0]?.headers.cookie).toContain('mine=1');
}, 90_000);

test('a copy that cannot be launched does not stay', async () => {
  const paths = sessionPaths('copy-broken');
  ensurePrivateDir(paths.root);
  saveBinding(paths, { browser: 'chromium', label: 'Chromium', userDataDir: userData, profileDirectory: 'Default', executable: '/bin/false', copy: true });
  engine = await createEngine('copy-broken');
  await expect(engine.open({})).rejects.toThrow();
  expect(copiesIn(paths.root)).toEqual([]);
}, 60_000);

test('--copy asks which profile', async () => {
  engine = await createEngine(`copy-${String(++seq)}`);
  await expect(engine.open({ copy: true })).rejects.toThrow(/a copy of which profile/);
  await expect(engine.open({ copy: true, profile: 'rastro' })).rejects.toThrow(/a copy of which profile/);
  await expect(engine.open({ copy: true, attach: '9222' })).rejects.toThrow(/cannot be combined/);
});

test('a copy left by a session that was killed goes when another one opens', async () => {
  const env = { ...process.env, XDG_RUNTIME_DIR: join(home, 'run') };
  const paths = sessionPaths('copy-killed');
  ensurePrivateDir(paths.root);
  saveBinding(paths, { browser: 'chromium', label: 'Chromium', userDataDir: userData, profileDirectory: 'Default', executable: resolveExecutablePath(), copy: true });
  // Not spawnSync: the site is served from this process.
  const opened = await promisify(execFile)(process.execPath, [BIN, '-s', 'copy-killed', 'open', `${site.url}/writer`], { env });
  expect(opened.stdout).toContain('a copy of Chromium');
  expect(site.seen.find((r) => r.path === '/writer')?.headers.cookie).toBe('login=ada');
  expect(copiesIn(paths.root)).toHaveLength(2);
  expect(sweepProfileCopies()).toEqual([]); // in use

  const pid = (JSON.parse(readFileSync(join(paths.root, 'profile-copy.json'), 'utf8')) as { pid: number }).pid;
  process.kill(pid, 'SIGKILL');
  await until('the session to die', () => sweepProfileCopies(true).includes('copy-killed'));
  expect(copiesIn(paths.root)).toHaveLength(2);

  // Asking what gc would do removes nothing; purging takes a copy kept elsewhere too.
  expect((await runGc(['--dry-run'])).text).toContain('copy-killed: copied profile would be removed');
  expect(copiesIn(paths.root)).toHaveLength(2);
  engine = await createEngine(`copy-${String(++seq)}`);
  await engine.open({});
  expect(copiesIn(paths.root)).toEqual([]);

  const elsewhere = join(home, 'rastro-copy-copy-killed');
  mkdirSync(elsewhere);
  writeFileSync(join(paths.root, 'profile-copy.json'), JSON.stringify({ dir: elsewhere, pid, command: 'gone' }));
  purgeSession('copy-killed');
  expect(existsSync(elsewhere)).toBe(false);
}, 120_000);
