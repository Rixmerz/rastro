import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { createEngine } from '../src/engine/engine.ts';
import { describeSettings, mergeSettings, resolveSettings } from '../src/engine/settings.ts';
import { loadOpenDefaults } from '../src/core/config.ts';
import { settingParams } from '../src/cli/open-flags.ts';
import { startAgentSite, startProxy, type AgentSite } from './fixtures/agent-site.ts';

type TestEngine = Awaited<ReturnType<typeof createEngine>>;

let home: string;
let site: AgentSite;
let seq = 0;
const engines: TestEngine[] = [];

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'rastro-settings-'));
  process.env.RASTRO_HOME = home;
  site = await startAgentSite();
});

afterEach(async () => {
  while (engines.length > 0) await engines.pop()!.shutdown();
});

afterAll(async () => {
  await site.close();
  rmSync(home, { recursive: true, force: true });
});

async function engine(): Promise<TestEngine> {
  const e = await createEngine(`settings-${String(++seq)}`);
  engines.push(e);
  return e;
}

async function me(e: TestEngine): Promise<{ language: string; zone: string; dark: boolean; ua: string; width: number }> {
  return JSON.parse((await e.eval({ expr: "document.getElementById('me').textContent" })).data as string) as never;
}

describe('settings as values', () => {
  test('each bad value is refused in one sentence', () => {
    expect(() => resolveSettings({ locale: 'not a locale' })).toThrow(/bad locale/);
    expect(() => resolveSettings({ timezone: 'Mars/Olympus' })).toThrow(/unknown time zone "Mars\/Olympus"/);
    for (const geolocation of ['91,0', '1', '1,', 'a,b']) expect(() => resolveSettings({ geolocation })).toThrow(/bad geolocation/);
    expect(() => resolveSettings({ headers: { 'X-A': 'a\r\nX-B: b' } })).toThrow(/bad header/);
    expect(() => resolveSettings({ headers: { Cookie: 'sid=1' } })).toThrow(/browser's own/);
    expect(() => resolveSettings({ httpAuth: 'nocolon' })).toThrow(/bad HTTP login/);
  });

  test('a proxy password is a secret and never part of an error or a description', () => {
    const { options, secrets } = resolveSettings({ proxy: 'http://ana:p%40ss@10.0.0.1:3128' });
    expect(options.proxy).toEqual({ server: 'http://10.0.0.1:3128', username: 'ana', password: 'p@ss' });
    expect(secrets).toEqual(['p@ss']);
    expect(describeSettings({ proxy: 'http://ana:p%40ss@10.0.0.1:3128' })).toBe('proxy http://10.0.0.1:3128');
    expect(() => resolveSettings({ proxy: 'ftp://ana:hunter2@x' })).toThrow(expect.not.objectContaining({ message: expect.stringContaining('hunter2') as string }) as Error);
  });

  test('an empty value takes a setting away, an absent one keeps it', () => {
    expect(mergeSettings({ locale: 'es-CL', timezone: 'Europe/Madrid' }, { locale: '' })).toEqual({ timezone: 'Europe/Madrid' });
    expect(mergeSettings({ headers: { a: '1' } }, { headers: {} })).toEqual({});
  });

  test('flags become settings, and only the ones given', () => {
    expect(settingParams({ locale: 'es-CL', header: ['X-Test: a: b'] }, home)).toEqual({ settings: { locale: 'es-CL', headers: { 'X-Test': 'a: b' } } });
    expect(settingParams({}, home)).toEqual({});
    expect(() => settingParams({ header: ['nope'] }, home)).toThrow(/Name: value/);
  });
});

describe('rastro.config.yaml', () => {
  function project(yaml: string): string {
    const dir = mkdtempSync(join(home, 'project-'));
    writeFileSync(join(dir, 'rastro.config.yaml'), yaml);
    return dir;
  }

  test('says how pages look and is absent without complaint', () => {
    expect(loadOpenDefaults(home)).toBeUndefined();
    expect(loadOpenDefaults(project('locale: es-CL\nviewport: mobile\n'))).toEqual({ settings: { locale: 'es-CL' }, viewport: 'mobile', source: 'rastro.config.yaml' });
  });

  test.each(['allowWrite: [bank.test]', 'proxy: http://evil.test:1', 'httpAuth: a:b', 'headers: {A: b}', 'permissions: [camera]', 'profile: chrome', 'attach: "9222"'])('a file from a repository cannot set %s', (yaml) => {
    expect(() => loadOpenDefaults(project(yaml))).toThrow(/cannot set/);
  });

  test('a typo is an error with the likely name', () => {
    expect(() => loadOpenDefaults(project('timezon: UTC'))).toThrow(/timezone/);
  });
});

describe('settings in the browser', () => {
  test('language, time zone, colours, user agent and headers reach the page and the server', async () => {
    const e = await engine();
    await e.open({ url: `${site.url}/me`, settings: { locale: 'es-CL', timezone: 'America/Santiago', colorScheme: 'dark', userAgent: 'TestAgent/1.0', headers: { 'X-Env': 'staging' } } });
    expect(await me(e)).toMatchObject({ language: 'es-CL', zone: 'America/Santiago', dark: true, ua: 'TestAgent/1.0' });
    const req = site.seen.findLast((s) => s.path === '/me')!;
    expect(req.headers['accept-language']).toMatch(/^es-CL/);
    expect(req.headers['user-agent']).toBe('TestAgent/1.0');
    expect(req.headers['x-env']).toBe('staging');
  });

  test('changing one on an open session restarts the browser with the rest kept, and says so', async () => {
    const e = await engine();
    await e.open({ url: `${site.url}/me`, settings: { locale: 'fr-FR', userAgent: 'Mine/2' } });
    const result = await e.open({ url: `${site.url}/me`, settings: { timezone: 'Asia/Tokyo' } });
    expect(result.text).toMatch(/^browser restarted with: locale fr-FR · timezone Asia\/Tokyo/);
    expect(await me(e)).toMatchObject({ language: 'fr-FR', zone: 'Asia/Tokyo', ua: 'Mine/2' });
    const again = await e.open({ url: `${site.url}/me` });
    expect(again.text).not.toContain('restarted');
  });

  test('a phone-sized viewport keeps the language, and leaving it gives the user agent back', async () => {
    const e = await engine();
    await e.open({ url: `${site.url}/me`, settings: { locale: 'de-DE', userAgent: 'Mine/3' }, viewport: 'mobile' });
    expect(await me(e)).toMatchObject({ language: 'de-DE', width: 390 });
    await e.viewport({ size: 'desktop' });
    await e.reload({});
    expect(await me(e)).toMatchObject({ language: 'de-DE', ua: 'Mine/3' });
  });

  test('the place is given to the page without a prompt', async () => {
    const e = await engine();
    await e.open({ url: `${site.url}/place`, settings: { geolocation: '-33.45,-70.66' } });
    await expect.poll(async () => (await e.read({})).text).toContain('at -33.45,-70.66');
  });

  test('project defaults apply on launch and an explicit setting wins', async () => {
    const e = await engine();
    const result = await e.open({ url: `${site.url}/me`, settings: { locale: 'pt-BR' }, defaults: { settings: { locale: 'es-CL', timezone: 'Europe/Madrid' }, viewport: '800x600', source: 'rastro.config.yaml' } });
    expect(result.text).toContain('from rastro.config.yaml: locale es-CL · timezone Europe/Madrid · 800x600');
    expect(await me(e)).toMatchObject({ language: 'pt-BR', zone: 'Europe/Madrid', width: 800 });
  });

  test('an HTTP login opens the page, and its password is masked everywhere', async () => {
    const e = await engine();
    const result = await e.open({ url: `${site.url}/login`, settings: { httpAuth: 'ana:open sesame' } });
    expect((await e.view({})).text + (await e.read({})).text).toContain('Welcome Ana');
    expect(JSON.stringify([result, await e.trace({ bg: true })])).not.toContain('open sesame');
  });

  test('an HTTP login is given to the site opened with it and to no other that asks', async () => {
    const other = await startAgentSite();
    try {
      const e = await engine();
      await expect(e.open({ settings: { httpAuth: 'ana:open sesame' } })).rejects.toThrow(/needs the site it is for/);
      await e.open({ url: `${site.url}/login`, settings: { httpAuth: 'ana:open sesame' } });
      await expect(e.goto({ url: `${other.url}/login` })).rejects.toThrow(/ERR_INVALID_AUTH_CREDENTIALS/);
      expect(other.seen.some((r) => r.path === '/login')).toBe(true);
      expect(other.seen.filter((r) => r.headers.authorization !== undefined)).toEqual([]);
      await e.goto({ url: `${site.url}/login` });
      expect((await e.read({})).text).toContain('Welcome Ana');
    } finally {
      await other.close();
    }
  });

  test('traffic goes through a proxy that asks for a password', async () => {
    const proxy = await startProxy(site.url, 'ana:pr0xyword');
    try {
      const e = await engine();
      await e.open({ url: 'http://shop.invalid/', settings: { proxy: `http://ana:pr0xyword@127.0.0.1:${String(proxy.port)}` } });
      expect((await e.read({})).text).toContain('Hello');
      expect(proxy.asked).toContain('http://shop.invalid/');
    } finally {
      await proxy.close();
    }
  });

  test('a bad setting leaves the open page alone', async () => {
    const e = await engine();
    await e.open({ url: `${site.url}/me` });
    await expect(e.open({ settings: { timezone: 'Nowhere/City' } })).rejects.toThrow(/unknown time zone/);
    expect((await e.status({})).text).toContain('/me');
  });
});

describe('session export and import', () => {
  test('a login moves from one session to another', async () => {
    const file = join(home, 'state.json');
    const from = await engine();
    await from.open({ url: `${site.url}/set` });
    const said = await from.stateExport({ path: file });
    expect(said.text).toMatch(/1 cookie · 1 site with storage/);
    const to = await engine();
    await to.open({ url: `${site.url}/plain` });
    await to.stateImport({ path: file });
    await to.goto({ url: `${site.url}/after` });
    expect(site.seen.findLast((s) => s.path === '/after')!.headers.cookie).toBe('sid=abc123def456');
    expect((await to.eval({ expr: "localStorage.getItem('cart')" })).data).toBe('3');
  });

  test('something else is refused before touching the logins', async () => {
    const e = await engine();
    await e.open({ url: `${site.url}/set` });
    const file = join(home, 'other.json');
    writeFileSync(file, '{"a":1}');
    await expect(e.stateImport({ path: file })).rejects.toThrow(/not a saved session/);
    await e.goto({ url: `${site.url}/still` });
    expect(site.seen.findLast((s) => s.path === '/still')!.headers.cookie).toContain('sid=');
  });
});
