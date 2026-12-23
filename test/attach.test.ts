import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { removeTree } from '../src/core/remove-tree.ts';
import { resolveAttach } from '../src/engine/attach.ts';
import { createEngine } from '../src/engine/engine.ts';
import { resolveExecutablePath } from '../src/engine/session.ts';
import type { MinimalView } from '../src/perception/view.ts';
import { startAgentSite, type AgentSite } from './fixtures/agent-site.ts';

type TestEngine = Awaited<ReturnType<typeof createEngine>>;

describe('where to attach', () => {
  test('a port or an endpoint of this machine', () => {
    expect(resolveAttach('9222').endpoint).toBe('http://127.0.0.1:9222');
    expect(resolveAttach('ws://localhost:9222/devtools/browser/ab-1').endpoint).toBe('ws://localhost:9222/devtools/browser/ab-1');
  });

  test('never another machine, whatever it is called', () => {
    for (const url of ['http://10.0.0.5:9222', 'ws://evil.test/devtools/browser/x', 'http://127.0.0.1.evil.test:9222']) {
      expect(() => resolveAttach(url)).toThrow(/is another machine/);
    }
    expect(() => resolveAttach('ftp://127.0.0.1')).toThrow(/bad endpoint/);
    expect(() => resolveAttach('99999')).toThrow(/bad port/);
  });

  test.runIf(process.platform === 'linux')('a browser by name, from the address it leaves in its profile', () => {
    const config = mkdtempSync(join(tmpdir(), 'rastro-attach-config-'));
    try {
      const env = { XDG_CONFIG_HOME: config, HOME: config };
      expect(() => resolveAttach('chromium', env)).toThrow(/is not accepting connections/);
      expect(() => resolveAttach('chromum', env)).toThrow(/did you mean chromium/);
      mkdirSync(join(config, 'chromium'));
      writeFileSync(join(config, 'chromium', 'DevToolsActivePort'), '41234\n/devtools/browser/0-1-2\n');
      expect(resolveAttach('chromium', env).endpoint).toBe('ws://127.0.0.1:41234/devtools/browser/0-1-2');
      const flatpak = join(config, '.var/app/com.google.Chrome/config/google-chrome');
      mkdirSync(flatpak, { recursive: true });
      writeFileSync(join(flatpak, 'DevToolsActivePort'), '41235\n/devtools/browser/0-1-3\n');
      expect(resolveAttach('chrome', env).endpoint).toBe('ws://127.0.0.1:41235/devtools/browser/0-1-3');
    } finally {
      rmSync(config, { recursive: true, force: true });
    }
  });
});

describe('in the browser the person has open', () => {
  let home: string;
  let site: AgentSite;
  let child: ChildProcess;
  let port: string;
  /** The person: a second client of the same browser. */
  let person: Browser | undefined;
  let theirs: Page;
  let engine: TestEngine;
  let seq = 0;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'rastro-attach-'));
    process.env.RASTRO_HOME = home;
    site = await startAgentSite();
    const profile = join(home, 'person');
    child = spawn(resolveExecutablePath(), ['--headless=new', '--disable-gpu', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', 'about:blank'], { stdio: 'ignore', detached: true });
    const address = join(profile, 'DevToolsActivePort');
    const giveUp = Date.now() + 20_000;
    while (!existsSync(address) || !readFileSync(address, 'utf8').includes('/devtools/')) {
      if (Date.now() > giveUp) throw new Error('the browser did not start');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    port = readFileSync(address, 'utf8').split('\n')[0]!;
    person = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { noDefaults: true });
    theirs = person!.contexts()[0]!.pages()[0]!;
    theirs.on('dialog', () => {}); // seen, and left for them to answer
    await theirs.goto(`${site.url}/writer`);
  });

  afterEach(async () => {
    await engine.shutdown();
    site.seen.length = 0;
  });

  afterAll(async () => {
    // The executable may be a script that starts the browser: a signal to it
    // alone would leave the browser running, so its whole group gets it.
    await person?.close().catch(() => undefined);
    process.kill(-child.pid!);
    await new Promise((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve(null) : child.once('exit', resolve)));
    await site.close();
    removeTree(home);
  });

  async function attach(params: Record<string, unknown> = {}): Promise<string> {
    engine = await createEngine(`attach-${String(++seq)}`);
    return (await engine.open({ attach: port, url: `${site.url}/writer?mine`, ...params })).text;
  }

  async function click(name: string): Promise<string> {
    const view = (await engine.view({ find: name })).data as MinimalView;
    const item = view.regions.flatMap((r) => r.items).find((i) => i.name === name)!;
    return (await engine.act({ ref: item.ref, kind: 'click' })).text;
  }

  test('works in a tab of its own and closing leaves the browser and its tabs', async () => {
    const said = await attach();
    expect(said).toMatch(/attached to the person's browser .* in a tab of its own/);
    expect(theirs.url()).toBe(`${site.url}/writer`);
    expect((await engine.view({})).text).toContain('Save');
    expect((await engine.status({})).data).toMatchObject({ borrowed: true, attended: false });
    await engine.shutdown();
    expect(person!.isConnected()).toBe(true);
    await expect.poll(() => person!.contexts()[0]!.pages().map((p) => p.url())).toEqual([`${site.url}/writer`]);
    expect(await theirs.evaluate(() => 1 + 1)).toBe(2);
  });

  test('our writes are held, from the page, a frame and a popup', async () => {
    await attach();
    expect(await click('Save')).toMatch(/blocked/);
    expect(await click('Save inside')).toMatch(/blocked/);
    // On a busy machine the popup can open after the click has settled, so the
    // log is asked rather than the click's own line.
    await click('Open popup');
    await expect.poll(async () => JSON.stringify((await engine.trace({ bg: true, limit: 1000 })).data)).toMatch(/"blocked_write"[^}]*from=popup/);
    await expect.poll(async () => ((await engine.tabs({})).data as { theirs?: boolean }[]).filter((t) => !t.theirs).length).toBe(2);
    expect(site.writes()).toEqual([]);
  });

  // A page loaded before the guard and one loaded behind it take different paths.
  test.each(['before', 'after'])('what the person does in a tab loaded %s attaching goes through and is not recorded', async (when) => {
    await attach();
    if (when === 'after') await theirs.reload();
    await theirs.getByRole('button', { name: 'Save', exact: true }).click();
    await theirs.frameLocator('iframe').getByRole('button', { name: 'Save inside' }).click();
    await expect.poll(() => site.writes().map((w) => w.path)).toEqual(['/write?from=page', '/write?from=frame']);
    const [popup] = await Promise.all([theirs.waitForEvent('popup'), theirs.getByRole('button', { name: 'Open popup' }).click()]);
    await expect.poll(() => site.writes().map((w) => w.path)).toContain('/write?from=popup');
    await popup.close();
    const trace = (await engine.trace({ bg: true, limit: 1000 })).data;
    expect(JSON.stringify(trace)).not.toContain('from=');
  });

  test('a question in their tab waits for them', async () => {
    await attach();
    const asked = theirs.waitForEvent('dialog');
    const clicked = theirs.getByRole('button', { name: 'Delete' }).click();
    const dialog = await asked;
    await engine.view({});
    await dialog.accept();
    await clicked;
    await expect.poll(() => theirs.locator('#said').textContent()).toBe('deleted');
  });

  test('a tab they hand over is guarded from then on, and stays open', async () => {
    await attach();
    const { text } = await engine.tabs({});
    expect(text).toMatch(/the person's own tabs[\s\S]*p1/);
    await engine.tabs({ select: 'p1' });
    expect(await click('Save')).toMatch(/blocked/);
    expect(await click('Save inside')).toMatch(/blocked/);
    expect(site.writes()).toEqual([]);
    const own = ((await engine.tabs({})).data as { id: string; url: string }[]).find((t) => t.url === theirs.url())!;
    await expect(engine.tabs({ close: own.id })).rejects.toThrow(/person's own tab/);
    await engine.shutdown();
    expect(theirs.isClosed()).toBe(false);
  });

  test('takes the browser as it is', async () => {
    engine = await createEngine('attach-refused');
    for (const extra of [{ headed: true }, { settings: { locale: 'es' } }, { profile: 'chromium' }, { pwTrace: true }]) {
      await expect(engine.open({ attach: port, ...extra })).rejects.toThrow(/attach cannot be combined/);
    }
    await engine.open({ attach: port });
    await expect(engine.open({ settings: { locale: 'es' } })).rejects.toThrow(/settings are theirs/);
    await expect(engine.open({ attach: '1' })).rejects.toThrow(/already has a browser/);
  });

  test('nobody there is said plainly', async () => {
    engine = await createEngine('attach-nobody');
    await expect(engine.open({ attach: '1' })).rejects.toThrow(/cannot attach to the browser at port 1/);
  });
});
