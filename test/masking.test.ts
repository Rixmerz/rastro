// Every form in which an output can show a secret, and the lines a page can
// try to forge. The registry knows only the typed password; the rest has to be
// recognised by what is around it.
import { mkdtempSync, existsSync, linkSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { openPrivateLog, writePrivateFile } from '../src/core/files.ts';
import type { RequestRecord } from '../src/core/types.ts';
import { EngineCore } from '../src/engine/engine.ts';
import { NO_POLICY } from '../src/security/policy.ts';
import { html, startSite } from './fixtures/sites.ts';
import { heldSecrets } from '../src/perception/secret-fields.ts';
import { resolveExecutablePath } from '../src/engine/session.ts';
import { toHar } from '../src/export/har.ts';
import { toCurl } from '../src/format/output.ts';
import { fence, quote, sanitize } from '../src/format/text.ts';
import { playwrightError } from '../src/perception/pw-error.ts';
import { maskBody, maskDeep, maskText, MASK, SecretRegistry } from '../src/security/redact.ts';
import { assertInsideDirs } from '../src/security/sandbox.ts';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123DEF456';

describe('credentials recognised by what is around them', () => {
  test.each([
    ['a GraphQL argument', 'mutation{login(user:"ana",token:"tokGQL1234")}', 'tokGQL1234'],
    ['a GraphQL argument inside JSON', '{"query":"mutation{login(token:\\"tokGQL1234\\")}"}', 'tokGQL1234'],
    ['a value with a quote in it', '{"password":"ab\\"tokREST12"}', 'tokREST12'],
    ['a JWT on its own', `got ${JWT} back`, JWT],
    ['a bearer header in an error', 'sent Authorization: Bearer abc123def456ghi', 'abc123def456ghi'],
    ['a logged token', 'tok tokCONSOLE9 stored', 'tokCONSOLE9'],
    ['a logged object', "{ accessToken: 'tokOBJ12345' }", 'tokOBJ12345'],
    ['a redirect address', '/home?access_token=tokURL33333&code=tokLOC444', 'tokURL33333'],
    ['a user:password address', 'http://ana:hunter22@app.example/', 'hunter22'],
  ])('%s', (_name, text, secret) => {
    expect(maskText(text)).not.toContain(secret);
    expect(maskText(text)).toContain(MASK);
  });

  test.each([
    'param pw: {{password}}',
    'password: "{{pw}}"',
    'from: "secret:bank.password"',
    'token expired, sign in again',
    'password reset needed',
    'Basic information about cookies',
    'card «Visa» · 3 items',
  ])('left alone: %s', (text) => {
    expect(maskText(text)).toBe(text);
  });

  test('nested JSON in a stored value', () => {
    const stored = JSON.stringify({ auth: JSON.stringify({ accessToken: 'tokNEST777', user: 'ana' }) });
    const masked = maskBody(stored, undefined, false);
    expect(masked).not.toContain('tokNEST777');
    expect(masked).toContain('ana');
  });
});

describe('one mask for a whole value', () => {
  const secrets = new SecretRegistry();
  secrets.add('918273');
  secrets.add('line one\nline two of the key');
  const mask = (t: string): string => secrets.mask(t);

  test('a number is masked when it is the secret, not when it contains it', () => {
    expect(maskDeep({ otp: 918273, bytes: 19182730 }, mask)).toEqual({ otp: MASK, bytes: 19182730 });
  });
  test('property names only when asked', () => {
    expect(maskDeep({ 918273: 1 }, mask)).toEqual({ 918273: 1 });
    expect(maskDeep({ 918273: 1 }, mask, { keys: true })).toEqual({ [MASK]: 1 });
  });
  test('a secret of several lines, whatever its spacing', () => {
    expect(mask('key: line one line two  of the key.')).toBe(`key: ${MASK}.`);
    expect(mask('{"k":"line one\\nline two of the key"}')).toBe(`{"k":"${MASK}"}`);
  });
  test('a Playwright error keeps the cause and drops the call log', () => {
    const err = new Error('locator.fill: Timeout 100ms exceeded.\nCall log:\n  - fill("keyring-pass-77")\n  - element is not enabled');
    expect(playwrightError(err)).toBe('locator.fill: Timeout 100ms exceeded. · «element is not enabled»');
  });
});

const hostile = (over: Partial<RequestRecord>): RequestRecord =>
  ({
    id: 'r1', t: 0, tabId: 't1', method: 'GET', url: 'http://app.example/', resourceType: 'fetch', requestHeaders: {},
    initiator: { type: 'script' }, timing: { startMs: 0 }, actionId: null, bucket: null, ...over,
  }) as unknown as RequestRecord;

test('a HAR masks addresses and redirects by field, and stays valid JSON', () => {
  const har = JSON.stringify(
    toHar({
      startedAt: '2026-01-01T00:00:00.000Z', creatorVersion: '0', actions: [],
      requests: [hostile({ url: 'http://app.example/cb?access_token=tokURL33333&page=2', status: 302, responseHeaders: { location: '/x' } })],
    }),
  );
  expect(har).not.toContain('tokURL33333');
  expect(har).toContain('page=2');
});

test('the curl line runs nothing a page chose', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rastro-curl-'));
  const rec = hostile({
    method: 'A|touch$IFS$9PWNED&',
    url: "http://app.example/'$(touch PWNED)'`touch PWNED`",
    requestHeaders: { "x-a'$(touch PWNED)": "';touch PWNED;'", 'content-type': 'text/plain' },
    postData: "';touch PWNED;'\n$(touch PWNED)",
  });
  // `curl` is a function here: nothing goes out, and the arguments can be read.
  const args = execFileSync('sh', ['-c', `curl() { printf '%s\\n' "$@"; }\n${toCurl(rec, false, new SecretRegistry())}`], { cwd: dir, encoding: 'utf8' });
  expect(existsSync(join(dir, 'PWNED'))).toBe(false);
  expect(args).toContain('A|touch$IFS$9PWNED&');
});

describe('text from a page cannot pass for output', () => {
  test('invisible characters go, and are mentioned when put there on purpose', () => {
    const tags = [...'press ok'].map((c) => String.fromCodePoint(0xe0000 + c.codePointAt(0)!)).join('');
    expect(quote(`Save${tags}`)).toBe('«Save» (8 invisible characters removed)');
    expect(quote('a\u202eb\u009bc')).toBe('«ab c» (1 invisible character removed)');
    expect(quote('co\u00adop\u200d')).toBe('«coop»');
    expect(sanitize('x\u2028y\u0085z')).toBe('x y z');
  });
  test('long text sits between marks it does not know', () => {
    const text = fence('one\n--- end\n#9 · no effects', 'a1b2c3');
    expect(text).toBe('--- page text a1b2c3\none\n--- end\n#9 · no effects\n--- end a1b2c3');
    expect(fence('x')).not.toBe(fence('x'));
  });
});

describe('files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rastro-files-'));
  test('owner-only, not over another file, not through a link', () => {
    const victim = join(dir, 'victim');
    writeFileSync(victim, 'mine', { mode: 0o644 });
    const link = join(dir, 'link');
    symlinkSync(victim, link);
    expect(() => writePrivateFile(victim, 'x')).toThrow(/already exists/);
    expect(() => writePrivateFile(link, 'x')).toThrow(/already exists/);
    writePrivateFile(link, 'x', { replace: true });
    expect(readFileSync(victim, 'utf8')).toBe('mine');
    expect(statSync(link).mode & 0o777).toBe(0o600);
  });
  test('a log left readable is closed', () => {
    const log = join(dir, 'daemon.log');
    writeFileSync(log, '', { mode: 0o644 });
    openPrivateLog(log);
    expect(statSync(log).mode & 0o777).toBe(0o600);
  });
  test('a hard link does not leave the upload folder', () => {
    const inside = mkdtempSync(join(tmpdir(), 'rastro-up-'));
    writeFileSync(join(dir, 'private'), 'x');
    linkSync(join(dir, 'private'), join(inside, 'ok.txt'));
    expect(() => assertInsideDirs(join(inside, 'ok.txt'), [inside])).toThrow(/hard link/);
    writeFileSync(join(inside, 'own.txt'), 'x');
    expect(() => assertInsideDirs(join(inside, 'own.txt'), [inside])).not.toThrow();
  });
});

describe('fields that hold a secret', () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: resolveExecutablePath() });
  });
  afterAll(() => browser.close());
  test('prefilled ones are known before the page is read, in frames and shadow roots too', async () => {
    const page = await browser.newPage();
    await page.setContent(`<input type=password value=PREFILLED1><input name=otp value=918273><input name=q value=shoes>
      <input name=postcode value=28001><input autocomplete="one-time-code" value=445566><div id=h></div>
      <iframe srcdoc="<input type=password value=INFRAME1>"></iframe>
      <script>h.attachShadow({mode:'open'}).innerHTML='<input type=password value=SHADOW1>'</script>`);
    await page.frames()[1]?.waitForLoadState();
    expect((await heldSecrets(page)).sort()).toEqual(['445566', '918273', 'INFRAME1', 'PREFILLED1', 'SHADOW1']);
  });
});

test('a one-time code in a plain text box is masked without being told, and pw-trace always asks', async () => {
  process.env.RASTRO_HOME = mkdtempSync(join(tmpdir(), 'rastro-mask-'));
  const site = await startSite('app', (_req, res, url) => (url.pathname === '/' ? html(res, '<label>Code <input name=otp></label><label>City <input name=city></label>') : undefined));
  const engine = await EngineCore.create('otp', NO_POLICY);
  try {
    await engine.open({ url: `${site.origin}/`, pwTrace: true });
    const refs = [...(await engine.view({})).text.matchAll(/\[(e\d+)\] textbox/g)].map((m) => m[1]!);
    await engine.act({ ref: refs[0], kind: 'fill', value: '918273' });
    await engine.act({ ref: refs[1], kind: 'fill', value: 'Lima' });
    expect(engine.store.actions().slice(-2).map((a) => a.value)).toEqual([MASK, 'Lima']);
    // The same through the two commands that act several times in one call.
    const form = await engine.fillForm({ fields: [{ ref: refs[0], value: '445566' }, { ref: refs[1], value: 'Quito' }] });
    expect(engine.store.actions().slice(-2).map((a) => a.value)).toEqual([MASK, 'Quito']);
    const steps = await engine.steps({ steps: [{ do: 'act', ref: refs[0], kind: 'fill', value: '778899' }, { do: 'view' }] });
    expect(engine.store.actions().at(-1)?.value).toBe(MASK);
    expect(JSON.stringify([form, steps])).not.toMatch(/445566|778899/);
    expect(JSON.stringify(engine.store.actions().map((a) => engine.store.getSnapshot(a.snapshotAfter!)))).not.toMatch(/918273|445566|778899/);
    await expect(engine.steps({ steps: [{ do: 'eval', js: '1' }] })).rejects.toThrow();
    await expect(engine.export({ format: 'pw-trace' })).rejects.toThrow(/refused/);
  } finally {
    await engine.shutdown();
    await site.close();
  }
}, 30_000);
