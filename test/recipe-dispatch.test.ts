// How `routine run` uses a recipe: when it may, what it says, and that it
// never sends twice. No browser: the browser half is a stand-in that counts.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { routinesStateDir, sessionPaths } from '../src/core/paths.ts';
import { stringifyRecipe, type RecipeRequest } from '../src/link/recipe.ts';
import { withFileLock } from '../src/link/runtime/lock.ts';
import { dispatchRoutine, type CallFn } from '../src/routines/dispatch.ts';
import { forgetLinkRuns, linkStatus, recordLinkRun } from '../src/routines/link-state.ts';
import { describeLink, isRoutine, readRoutine, type Routine } from '../src/routines/registry.ts';
import type { RoutineResult } from '../src/routines/result.ts';
import { contentHash } from '../src/routines/state.ts';
import { startRecordingServer, type RecordingServer } from './helpers/recording-server.ts';

let home: string;
let site: RecordingServer;
let browserRuns = 0;
const browser: CallFn = () => {
  browserRuns++;
  return Promise.resolve({ text: 'browser', data: { routine: 'note', ok: true, engine: 'browser', stepsRun: 1, writes: [], verified: true } });
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'rastro-dispatch-'));
  process.env.RASTRO_HOME = home;
  mkdirSync(join(home, 'flows'), { recursive: true });
  site = await startRecordingServer();
});
beforeEach(() => {
  browserRuns = 0;
  site.serve((_r, res) => void res.end('ok'));
});
afterAll(async () => {
  await site.close();
  rmSync(home, { recursive: true, force: true });
});

function linked(name: string, requests: RecipeRequest[], verified = true): () => Routine {
  const file = join(home, 'flows', `${name}.yaml`);
  const flow = `name: ${name}\ntool: { description: note, effect: write }\nparams: { title: { type: string, description: a } }\nsteps:\n  - open: ${site.origin}/new\n`;
  writeFileSync(file, flow);
  const recipe = stringifyRecipe({ flow: name, flowHash: contentHash(flow), params: ['title'], requests });
  writeFileSync(join(home, 'flows', `${name}.link.yaml`), recipe);
  if (verified) for (const title of ['a', 'b']) recordLinkRun(contentHash(recipe), { title });
  return () => {
    const entry = readRoutine(file);
    if (!isRoutine(entry)) throw new Error('not a routine');
    return entry;
  };
}
const save = (): RecipeRequest => ({ id: 'q1', method: 'POST', url: `${site.origin}/note`, xhr: true, headers: { 'content-type': 'application/json' }, json: { t: '{{title}}' }, expect: '2xx' });
const run = async (routine: () => Routine, engine: 'auto' | 'http' = 'auto', session = 'd'): Promise<{ text: string; result: RoutineResult }> => {
  const { text, data } = await dispatchRoutine(routine(), { title: 'Hello' }, session, { engine, callFn: browser, timeoutMs: 1000 });
  return { text, result: data as RoutineResult };
};

test('a write whose answer is lost is not repeated in the browser', async () => {
  const routine = linked('lost', [save()]);
  site.serve((_r, res) => void res.socket!.destroy());
  const { text, result } = await run(routine);
  expect(site.log.map((r) => r.text)).toEqual(['{"t":"Hello"}']);
  expect(browserRuns).toBe(0);
  expect(result).toMatchObject({ ok: false, engine: 'http', retrySafe: false });
  expect(text).toContain('POST /note (no answer: it may have been processed)');
  expect(text).toContain('do NOT retry');
  expect(text).not.toMatch(/retry is safe/);
});

test('a write that never left goes to the browser', async () => {
  const gone = await startRecordingServer();
  await gone.close();
  const { text, result } = await run(linked('refused', [{ ...save(), url: `${site.origin}/note` }, { ...save(), id: 'q0', method: 'GET', url: `${gone.origin}/x` }].reverse() as RecipeRequest[]));
  expect(site.log).toEqual([]);
  expect(browserRuns).toBe(1);
  expect(result.engine).toBe('browser');
  expect(text).toContain('gave way to the browser before any write');
});

test('a write the site did not take as recorded costs the recipe its trust, and says where it went', async () => {
  const routine = linked('changed', [save()]);
  site.serve((_r, res) => void res.writeHead(500).end());
  const { text } = await run(routine);
  expect(text).toContain('POST /note 500');
  expect(text).toContain('recipe: no longer trusted');
  expect(routine().link).toMatchObject({ state: 'fresh', verified: false });
  site.log.length = 0;
  await run(routine);
  expect([site.log.length, browserRuns]).toEqual([0, 1]);
});

test('good answers over http do not verify a recipe', async () => {
  const routine = linked('unproven', [save()], false);
  for (let i = 0; i < 3; i++) expect((await run(routine, 'http')).result.ok).toBe(true);
  expect(routine().link!.verified).toBe(false);
  await run(routine);
  expect(browserRuns).toBe(1);
});

test('runs of one session take turns; each starts from the cookies the last one left', async () => {
  const routine = linked('turns', [save()]);
  let sid = 1;
  site.serve((r, res) => {
    const known = r.headers.cookie?.split('; ').includes(`sid=${sid}`) ?? false;
    if (known) sid++;
    res.writeHead(known ? 200 : 403, known ? { 'set-cookie': `sid=${sid}; Path=/` } : {}).end();
  });
  const cookies = sessionPaths('turns').cookies;
  mkdirSync(join(cookies, '..'), { recursive: true });
  const jar = [{ name: 'sid', value: '1', domain: '127.0.0.1' }, { name: 'other', value: 'x', domain: 'other.test' }].map((c) => ({ ...c, hostOnly: true, path: '/', secure: false, expires: -1 }));
  writeFileSync(cookies, JSON.stringify(jar));
  const runs = await Promise.all([1, 2, 3].map(() => run(routine, 'http', 'turns')));
  expect(runs.map((r) => r.result.ok)).toEqual([true, true, true]);
  // The other site's cookie is still there.
  expect((JSON.parse(readFileSync(cookies, 'utf8')) as { value: string }[]).map((c) => c.value).sort()).toEqual(['4', 'x']);
});

test('a lock gives up in time, sending nothing', async () => {
  const lock = join(home, 'busy.lock');
  await withFileLock(lock, async () => {
    await expect(withFileLock(lock, () => Promise.resolve(), 100)).rejects.toThrow('another run is using this session; nothing was sent');
  });
  // Left by a crash before it could say whose it was.
  await withFileLock(lock, () => Promise.resolve('free'), 100);
});

describe('what proves a recipe', () => {
  const hash = (n: number): string => contentHash(`recipe ${n}`);

  test('two runs, and two values of every param', () => {
    expect(linkStatus(hash(1), ['a', 'b'])).toEqual({ verified: false, missing: 'needs two browser runs with other values of a, b' });
    recordLinkRun(hash(1), { a: '1', b: '1' });
    recordLinkRun(hash(1), { a: '2', b: '1' });
    expect(linkStatus(hash(1), ['a', 'b'])).toEqual({ verified: false, missing: 'needs a browser run with other values of b' });
    recordLinkRun(hash(1), { a: '1', b: '2' });
    expect(linkStatus(hash(1), ['a', 'b'])).toEqual({ verified: true });
  });

  test('without params, two runs', () => {
    recordLinkRun(hash(2), {});
    expect(linkStatus(hash(2), []).verified).toBe(false);
    recordLinkRun(hash(2), {});
    expect(linkStatus(hash(2), []).verified).toBe(true);
  });

  test('one mismatch outweighs everything, and http cannot wipe it', () => {
    for (const a of ['1', '2']) recordLinkRun(hash(3), { a });
    recordLinkRun(hash(3), { a: '3' }, 'POST /save: field total has another value');
    forgetLinkRuns(hash(3));
    const status = linkStatus(hash(3), ['a']);
    expect(status).toEqual({ verified: false, mismatch: 'POST /save: field total has another value' });
    expect(describeLink({ state: 'fresh', file: 'x', ...status } as never)).toBe('link wrong (POST /save: field total has another value; run flow link again)');
  });

  test('the values themselves are not written down', () => {
    recordLinkRun(hash(4), { password: 'hunter2-Secret' });
    expect(readFileSync(join(routinesStateDir(), 'links', `${hash(4)}.json`), 'utf8')).not.toContain('hunter2');
  });
});
