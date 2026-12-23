// The clients `flow emit` writes, in the places people put them: a CommonJS
// project, behind a symbolic link, with awkward names, defaults and lists of
// allowed values. Each one is really run.

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { assemble, runtimeBundle } from '../src/link/bundle.ts';
import { clientFileName, emitClient, envVars, type EmitInfo, type EmitLang } from '../src/link/emit.ts';
import type { Recipe } from '../src/link/recipe.ts';
import { paramProblem, type ClientParam } from '../src/link/runtime/client.ts';
import { withFileLock } from '../src/link/runtime/lock.ts';
import { validateRoutineParams } from '../src/routines/params.ts';
import type { Flow } from '../src/flow/format.ts';
import { startRecordingServer, type RecordingServer } from './helpers/recording-server.ts';

let dir: string;
let site: RecordingServer;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'rastro-client-'));
  site = await startRecordingServer();
});
beforeEach(() => {
  site.serve((_r, res) => void res.end('ok'));
});
afterAll(async () => {
  await site.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}
const exec = (program: string, args: string[], env: Record<string, string> = {}): Promise<Ran> =>
  new Promise((resolve) => execFile(program, args, { env: { ...process.env, ...env } }, (err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, stdout, stderr })));

const recipe = (more: Partial<Recipe> = {}): Recipe => {
  const params = more.params ?? [];
  return {
    flow: 'demo',
    flowHash: 'a'.repeat(64),
    params,
    requests: [{ id: 'q1', method: 'POST', url: `${site.origin}/save`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, form: params.map((name) => ({ name, value: `{{${name}}}` })) }],
    ...more,
  };
};

function write(lang: EmitLang, r: Recipe, info: Partial<EmitInfo> = {}, into = dir): string {
  const file = join(into, clientFileName(r.flow, lang));
  writeFileSync(file, emitClient(r, lang, { source: 'demo.link.yaml', verified: true, ...info }));
  return file;
}
const PROGRAM: Record<EmitLang, string[]> = { ts: [process.execPath], py: ['python3', '-I'] };
const start = (lang: EmitLang, file: string, args: string[], env?: Record<string, string>): Promise<Ran> => exec(PROGRAM[lang][0]!, [...PROGRAM[lang].slice(1), file, ...args], env);

describe.each(['ts', 'py'] as const)('the %s client', (lang) => {
  test('runs inside a CommonJS project and through a symbolic link', async () => {
    const project = join(dir, `commonjs-${lang}`);
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, 'package.json'), '{"type":"commonjs"}');
    const file = write(lang, recipe({ params: ['title'] }), {}, project);
    const link = join(dir, `tool-${lang}`);
    symlinkSync(file, link);
    for (const program of lang === 'ts' ? [file] : [file, link]) expect(await start(lang, program, ['--title', 'a'])).toMatchObject({ code: 0 });
    if (lang === 'ts') {
      // Node reads the extension from the real file.
      expect(await start(lang, link, ['--title', 'a'])).toMatchObject({ code: 0 });
    }
    expect(site.log.map((r) => r.text)).toEqual(['title=a', 'title=a']);
  });

  test.each(['import', 'print', 'json', 'replay', 'constructor', 'class'])('a flow and a param called %s', async (name) => {
    const file = write(lang, recipe({ flow: name, params: [name] }));
    expect(await start(lang, file, [`--${name}`, 'v'])).toMatchObject({ code: 0, stderr: '' });
    expect(site.log.map((r) => r.text)).toEqual([`${name}=v`]);
  });

  test('params called like the options of the client', async () => {
    const file = write(lang, recipe({ params: ['cookie', 'params', 'timeout'] }));
    expect(await start(lang, file, ['--param-cookie', 'a', '--params', 'b', '--timeout', 'c', '--cookie', 'sid=1'])).toMatchObject({ code: 0 });
    expect(site.log.map((r) => [r.text, r.headers.cookie])).toEqual([['cookie=a&params=b&timeout=c', 'sid=1']]);
  });

  test('defaults and allowed values, checked before the first request', async () => {
    const params: Record<string, ClientParam> = { title: { type: 'string' }, section: { type: 'string', enum: ['Tasks', 'News'], default: 'News' }, n: { type: 'integer', default: '1' } };
    const file = write(lang, recipe({ params: Object.keys(params) }), { params });
    expect(await start(lang, file, ['--title', 'a'])).toMatchObject({ code: 0 });
    expect(site.log.map((r) => r.text)).toEqual(['title=a&section=News&n=1']);
    site.log.length = 0;
    const failures = await Promise.all([['--title', 'a', '--section', 'Other'], ['--title', 'a', '--n', '1.5'], ['--section', 'News'], ['--title', 'a', '--nope', '1']].map((args) => start(lang, file, args)));
    expect(failures.map((f) => [f.code, f.stderr.trim()])).toEqual([
      [1, 'error: parameter section: expected one of Tasks, News, got "Other"'],
      [1, 'error: parameter n: expected an integer, got "1.5"'],
      [1, 'error: missing parameter title'],
      [1, 'error: unknown parameter nope (takes: title, section, n)'],
    ]);
    expect(site.log).toEqual([]);
  });

  test('a Cookie header goes to its site and not to the other ones of the recipe', async () => {
    // The two sites need two names: a cookie does not tell ports apart.
    const second = `http://localhost:${new URL(site.origin).port}`;
    const file = write(lang, recipe({ requests: [{ id: 'q1', method: 'GET', url: `${site.origin}/a` }, { id: 'q2', method: 'GET', url: `${second}/b` }] }));
    expect(await start(lang, file, ['--cookie', 'sid=1'])).toMatchObject({ code: 0 });
    expect(site.log.map((r) => [r.url, r.headers.cookie])).toEqual([['/a', 'sid=1'], ['/b', undefined]]);
  });

  test('keeps the cookie the site rotated, and leaves the file alone otherwise', async () => {
    let sid = 1;
    site.serve((r, res) => {
      const known = r.headers.cookie === `sid=${sid}`;
      if (known) sid++;
      res.writeHead(known ? 200 : 403, known ? { 'set-cookie': `sid=${sid}; Path=/` } : {}).end();
    });
    const cookies = join(dir, `rotating-${lang}.json`);
    writeFileSync(cookies, JSON.stringify([{ name: 'sid', value: '1', domain: '127.0.0.1', hostOnly: true, path: '/', secure: false, expires: -1 }]));
    const file = write(lang, recipe());
    // At once: the lock makes each one start from what the one before left.
    const runs = await Promise.all([1, 2, 3].map(() => start(lang, file, ['--cookie-file', cookies])));
    expect(runs.map((r) => r.stderr)).toEqual(['', '', '']);
    expect(sid).toBe(4);
    expect((JSON.parse(readFileSync(cookies, 'utf8')) as { value: string }[]).map((c) => c.value)).toEqual(['4']);
    expect(existsSync(`${cookies}.lock`)).toBe(false);
  });

  test('waits for a lock another language holds, and takes over a dead one', async () => {
    const cookies = join(dir, `locked-${lang}.json`);
    writeFileSync(cookies, '[]');
    const file = write(lang, recipe());
    let finished = false;
    const order: string[] = [];
    let running: Promise<Ran> | undefined;
    await withFileLock(`${cookies}.lock`, async () => {
      running = start(lang, file, ['--cookie-file', cookies]).then((r) => {
        finished = true;
        return r;
      });
      // A client without a cookie file takes no lock: once it is done, the other has had the time to be.
      const free = await start(lang, file, []);
      expect(free.code).toBe(0);
      order.push(finished ? 'did not wait' : 'waited');
    });
    expect((await running!).code).toBe(0);
    expect(order).toEqual(['waited']);

    const gone = await exec(process.execPath, ['-e', 'console.log(process.pid)']);
    writeFileSync(`${cookies}.lock`, gone.stdout.trim());
    expect(await start(lang, file, ['--cookie-file', cookies])).toMatchObject({ code: 0 });
  });

  test('text the page chose stays a comment', async () => {
    const mark = join(dir, `ran-${lang}`);
    const code = lang === 'ts' ? `await import('node:fs').then((f) => f.writeFileSync(${JSON.stringify(mark)}, ''))` : `open(${JSON.stringify(mark)}, "w")`;
    const warnings = ['\n', '\r', '\u2028', '\u2029', '\u0085', '\f', '*/\n'].map((end) => `field x${end}${code}${end}: left as recorded`);
    const file = write(lang, recipe({ warnings }), { source: `x\n${code}\n.yaml` });
    expect(await start(lang, file, [])).toMatchObject({ code: 0, stderr: '' });
    expect(existsSync(mark)).toBe(false);
  });

  test('data the page chose stays data', async () => {
    const odd = `"""\\"'${'`'}\${1}\n\u2028</script>😀`;
    const file = write(lang, recipe({ requests: [{ id: 'q1', method: 'POST', url: `${site.origin}/save`, headers: { 'content-type': 'application/json' }, json: JSON.parse(`{"__proto__":{"a":1},"constructor":2,"odd":${JSON.stringify(odd)}}`) as unknown }] }));
    expect(await start(lang, file, [])).toMatchObject({ code: 0 });
    expect(site.log[0]!.text).toBe(`{"__proto__":{"a":1},"constructor":2,"odd":${JSON.stringify(odd)}}`);
  });
});

test('keyring params never read a variable that means something else', () => {
  const r = recipe({ params: [], requests: [{ id: 'q1', method: 'GET', url: 'https://a.test/', query: ['path', 'apiKey', 'api_key', 'home'].map((name) => ({ name, value: `{{${name}}}` })) }] });
  expect(envVars(r)).toEqual({ path: 'PARAM_PATH', apiKey: 'API_KEY', api_key: 'API_KEY_2', home: 'PARAM_HOME' });
});

test('the bundled modules do not declare a name twice', () => {
  const names = [...runtimeBundle().code.matchAll(/^(?:async )?(?:function|const|let|class|interface|type) ([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]!);
  expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
});

test('the bundle is as good from the JavaScript the package ships', async () => {
  const source = new URL('../src/link/', import.meta.url);
  const { imports, code, names } = assemble((path) => ts.transpileModule(readFileSync(new URL(`${path}.ts`, source), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true } }).outputText);
  expect(code).not.toMatch(/^import /m);
  for (const name of ['runClient', 'clientMain', 'isMain', 'ReplayError']) expect(names).toContain(name);
  const file = join(dir, 'bundle.mjs');
  writeFileSync(file, `${imports}\n${code}\nconsole.log(typeof runClient);\n`);
  expect(await exec(process.execPath, [file])).toEqual({ code: 0, stdout: 'function\n', stderr: '' });
});

test('a client and Rastro accept the same values', () => {
  const values = ['', ' ', '0', '-3', '007', '1.5', '1e3', '0x10', 'Infinity', 'NaN', 'true', 'True', 'https://a.test/x', 'ftp://a.test', 'http:', 'javascript:x', '/tmp/a', 'a/b', '~/a', 'Tasks', '\u0663'];
  const defs: ClientParam[] = [{}, { type: 'integer' }, { type: 'number' }, { type: 'boolean' }, { type: 'url' }, { type: 'path' }, { enum: ['Tasks', '1.5'] }];
  for (const def of defs) {
    const flow = { name: 'x', params: { p: { type: 'string', ...def } }, steps: [] } as unknown as Flow;
    for (const value of values) {
      let accepted = true;
      try {
        validateRoutineParams(flow, { p: value });
      } catch {
        accepted = false;
      }
      expect(paramProblem(def, value) === undefined, `${JSON.stringify(def)} ${JSON.stringify(value)}`).toBe(accepted);
    }
  }
});
