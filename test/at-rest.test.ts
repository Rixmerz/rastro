// What a closed session leaves on the disk, judged by reading every byte of
// it: the passwords, cookies and tokens that went by are in no file of its
// trace, and what is left still says what happened.

import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { sessionPaths } from '../src/core/paths.ts';
import { EngineCore } from '../src/engine/engine.ts';
import { credentialsIn } from '../src/security/redact.ts';
import { html, startSite, type Site } from './fixtures/sites.ts';

const BIN = new URL('../bin/rastro.js', import.meta.url).pathname;
const PASSWORD = 'mellon-friend-7';
const COOKIE = 'c00kie9f8e7d6c5b4a';
const TOKEN = 't0ken-1a2b3c4d5e6f';
const IN_URL = 'u7l-9z8y7x6w5v';
const SECRETS = { PASSWORD, COOKIE, TOKEN, IN_URL };

let home: string;
let site: Site;
let seq = 0;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'rastro-at-rest-'));
  process.env.RASTRO_HOME = home;
  site = await startSite('shop', (_req, res, url) => {
    if (url.pathname === '/login') return html(res, '<form method=post action="/session"><label>Password <input type=password name=password></label><button>Enter</button></form>');
    if (url.pathname === '/session') {
      res.writeHead(302, { location: `/home?token=${IN_URL}`, 'set-cookie': `sid=${COOKIE}; Path=/` });
      res.end();
      return true;
    }
    if (url.pathname === '/home') {
      return html(res, `<h1>Welcome back</h1><p id=who></p><script>
        fetch('/api/me').then(r=>r.json()).then(me=>{ who.textContent='Ann'; console.log('ready', me.access_token); fetch('/api/visit',{method:'POST',headers:{authorization:'Bearer '+me.access_token,'content-type':'application/json'},body:JSON.stringify({page:'home',note:me.access_token})}) })
      </script>`);
    }
    if (url.pathname === '/api/me') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ name: 'Ann', plan: 'gold', access_token: TOKEN }));
      return true;
    }
  });
});

afterAll(async () => {
  await site.close();
  delete process.env.RASTRO_HOME;
  rmSync(home, { recursive: true, force: true });
});

/** Every file of the trace, as it is and with what was compressed opened. The
 * browser's profile and the cookie jar are its login, and stay. */
function onDisk(session: string): string {
  const { root, db } = sessionPaths(session);
  const parts: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (dir === root && /^(?:profile|cookies\.json)/.test(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else parts.push(readFileSync(path, 'latin1'));
    }
  };
  walk(root);
  const trace = new DatabaseSync(db, { readOnly: true });
  for (const { data } of trace.prepare('SELECT data FROM snapshots').all() as { data: Uint8Array | string }[]) parts.push(typeof data === 'string' ? data : gunzipSync(data).toString('utf8'));
  trace.close();
  return parts.join('\n');
}

const left = (session: string): string[] => {
  const disk = onDisk(session);
  return Object.entries(SECRETS).filter(([, value]) => [value, encodeURIComponent(value), Buffer.from(value).toString('base64').replace(/=+$/, '')].some((v) => disk.includes(v))).map(([name]) => name);
};

/** A login, and what the page does with it. The engine is still open. */
async function signedIn(): Promise<{ engine: EngineCore; session: string }> {
  const session = `at-rest-${String(++seq)}`;
  const engine = await EngineCore.create(session);
  await engine.open({ url: `${site.origin}/login`, allowWrite: [site.host], timeoutMs: 8000 });
  await engine.act({ text: 'Password', kind: 'fill', value: PASSWORD });
  await engine.act({ text: 'Enter', kind: 'click' });
  await engine.wait({ text: 'Ann' });
  return { engine, session };
}

function close(session: string, ...args: string[]): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, '-s', session, 'close', ...args], { env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' } });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    child.on('close', () => resolve(out));
  });
}

describe('closing a session', () => {
  test('takes its credentials off the disk and keeps the rest', async () => {
    const { engine, session } = await signedIn();
    const visit = engine.store.requests().find((r) => r.url.endsWith('/api/visit'))!;
    const me = engine.store.requests().find((r) => r.url.endsWith('/api/me'))!;
    expect(left(session)).toEqual(Object.keys(SECRETS));
    expect((await engine.close()).text).toBe('closed · passwords, cookies, tokens and bodies taken out of its trace');
    expect(left(session)).toEqual([]);

    // The session goes on from there, and does not pretend to know what it lost.
    const again = await EngineCore.create(session);
    try {
      expect((await again.history({})).text).toContain('Enter');
      const seen = (await again.request({ id: visit.id })).text;
      expect(seen).toContain('Bearer •••');
      expect(seen).toContain('"page":"home"');
      expect((await again.request({ id: me.id, body: true })).text).toContain('body not available: removed when the session was closed');
      await expect(again.request({ id: visit.id, reveal: true })).rejects.toThrow(/from before the session was closed/);

      await again.open({ url: `${site.origin}/login`, allowWrite: [site.host], timeoutMs: 8000 });
      site.reset();
      await expect(again.replay({ id: visit.id, yes: true })).rejects.toThrow(/from before the session was closed/);
      const file = join(home, 'enter.yaml');
      writeFileSync(file, `name: enter\nsteps:\n  - open: ${site.origin}/login\n`);
      await expect(again.flowLink({ file, from: 1, to: 3 })).rejects.toThrow(/from before the session was closed/);
      expect(site.writes()).toEqual([]);

      await again.act({ text: 'Password', kind: 'fill', value: PASSWORD });
      await again.act({ text: 'Enter', kind: 'click' });
    } finally {
      await again.close();
    }
    expect(left(session)).toEqual([]);
  }, 60_000);

  test('a flood keeps the bodies its map cites, without what is secret in them', async () => {
    const { engine, session } = await signedIn();
    const me = engine.store.requests().find((r) => r.url.endsWith('/api/me'))!;
    await engine.close({ bodies: 'mask' });
    expect(left(session)).toEqual([]);
    const again = await EngineCore.create(session);
    expect((await again.request({ id: me.id, body: true })).text).toContain('"plan":"gold"');
    await again.shutdown();
  }, 60_000);

  test('--keep-raw leaves it; one that was killed is cleaned by the next close', async () => {
    const { engine, session } = await signedIn();
    expect((await engine.close({ keepRaw: true })).text).toContain('keeps passwords, cookies and tokens on this disk');
    expect(left(session)).toEqual(Object.keys(SECRETS));
    expect(await close(session, '--keep-raw')).toContain('is not running · its trace keeps');
    expect(left(session)).toEqual(Object.keys(SECRETS));
    expect(await close(session)).toContain(`session ${session} is not running · passwords, cookies, tokens and bodies taken out`);
    expect(left(session)).toEqual([]);
    expect(await close(session)).toBe(`session ${session} is not running\n`);
  }, 60_000);
});

test('what counts as a credential, and what is a word like any other', () => {
  const found = credentialsIn({
    headers: [{ Cookie: 'theme=dark; lang=es-CL; sid=a1b2c3d4e5; j=x%3A9y8z7w6v' }, { 'set-cookie': 'r=n0m3r3fr3sh; Path=/\nq="quoted12345"; Secure' }, { Authorization: 'Bearer abc12345', 'x-api-key': 'k3y-k3y-k3y' }],
    texts: ['{"user":"ann-smith-1984","tokens":["z1z2z3z4z5"],"n":1}', 'name=ann&password=hunter2hunter2', 'plain words'],
    urls: ['https://a.test/home?token=u1u2u3u4u5&page=second-page-7'],
  });
  expect([...found].sort()).toEqual(['a1b2c3d4e5', 'abc12345', 'hunter2hunter2', 'k3y-k3y-k3y', 'n0m3r3fr3sh', 'quoted12345', 'u1u2u3u4u5', 'x%3A9y8z7w6v', 'x:9y8z7w6v', 'z1z2z3z4z5']);
});
