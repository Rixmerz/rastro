// Links one run and replays the recipe with the data of another against a
// local site that answers as the site did then. What decides is what the site
// received, compared with what the browser sent.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { compileRecipe, NotLinkable } from '../src/link/compile.ts';
import { CookieJar } from '../src/link/jar.ts';
import { parseRecipe, stringifyRecipe, type Recipe } from '../src/link/recipe.ts';
import { runRecipe } from '../src/link/run.ts';
import { readTraffic } from '../src/link/traffic.ts';
import { recipeDifference } from '../src/link/verify.ts';
import { EASY_TO_LINK_WRONG, KINDS_OF_SITE, recordsOf, type RecordedExchange, type RecordedRun, type RunPair } from './fixtures/recorded-runs.ts';
import { startRecordingServer, type Handler, type RecordingServer } from './helpers/recording-server.ts';

let dir: string;
let site: RecordingServer;
let bucket: RecordingServer;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'rastro-runs-'));
  site = await startRecordingServer();
  bucket = await startRecordingServer();
});

afterAll(async () => {
  await site.close();
  await bucket.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The run with its file really on disk, holding what the browser sent. */
function onDisk(run: RecordedRun): RecordedRun {
  const file = run.params['file'];
  if (file === undefined) return run;
  const path = join(dir, basename(file));
  writeFileSync(path, run.exchanges.find((e) => e.method === 'PUT')!.body!);
  return { ...run, params: { ...run.params, file: path } };
}

function link(run: RecordedRun): Recipe {
  const { requests, body } = recordsOf(run, site.origin);
  const recipe = compileRecipe({
    flow: 'demo',
    flowHash: 'a'.repeat(64),
    requests,
    body,
    params: run.params,
    callerParams: Object.keys(run.params),
    secretParams: [],
    uploads: run.uploads ?? {},
    uploadContent: (param) => readFileSync(run.params[param]!),
    cookies: cookieList(run),
    containsSecret: () => false,
    expected: ['POST * 2xx', 'PUT * 2xx', 'POST * 3xx'],
  });
  return parseRecipe(stringifyRecipe(recipe));
}

const cookieList = (run: RecordedRun): { name: string; value: string }[] => Object.entries(run.cookies ?? {}).map(([name, value]) => ({ name, value }));

/** Answers what the site answered in `run`, each answer once. */
function answers(run: RecordedRun, origin: string): Handler {
  const left = [...run.exchanges];
  return (r, res) => {
    const i = left.findIndex((e) => e.method === r.method && new URL(e.url, site.origin).href === origin + r.url);
    if (r.url === '/ok') return void res.end('ok');
    if (i < 0) return void res.writeHead(404).end();
    const [e] = left.splice(i, 1);
    res.writeHead(e!.status, e!.responseHeaders).end(e!.response);
  };
}

const NEW_VALUES: [RegExp, string][] = [
  [/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '<uuid>'],
  [/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<now>'],
];
const settled = (text: string): string => NEW_VALUES.reduce((t, [pattern, name]) => t.replace(pattern, name), text);
const sentByBrowser = (e: RecordedExchange) => ({ request: `${e.method} ${new URL(e.url, site.origin).href}`, body: settled(e.body ?? ''), headers: { ...e.headers } });

async function check({ run, expect: want }: RunPair): Promise<void> {
  const [first, second] = [onDisk(run(1, bucket.origin)), onDisk(run(2, bucket.origin))];
  if ('refused' in want) {
    expect(() => link(first)).toThrow(NotLinkable);
    expect(() => link(first)).toThrow(want.refused);
    return;
  }

  const recipe = link(first);
  const seen = recordsOf(second, site.origin);
  const difference = await recipeDifference(recipe, { traffic: readTraffic(seen.requests, seen.body), params: second.params }, cookieList(second));
  if ('caught' in want) {
    expect(difference).toMatch(want.caught);
    return;
  }

  site.serve(answers(second, site.origin));
  bucket.serve(answers(second, bucket.origin));
  const jar = new CookieJar();
  jar.store(site.origin, cookieList(second).map(({ name, value }) => `${name}=${value}; Path=/`));
  const done = await runRecipe(recipe, { params: second.params, jar, assertUploadAllowed: () => undefined, allowHost: () => true });

  const received = [...site.log.map((r) => ({ r, origin: site.origin })), ...bucket.log.map((r) => ({ r, origin: bucket.origin }))].filter(({ r }) => r.url !== '/ok');
  const order = (list: object[]): object[] => list.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const browser = second.exchanges.map(sentByBrowser);
  const names = new Set(second.exchanges.flatMap((e) => Object.keys(e.headers ?? {})));
  const mine = received.map(({ r, origin }) => ({ request: `${r.method} ${origin}${r.url}`, body: settled(r.text), headers: Object.fromEntries([...names].filter((n) => r.headers[n] !== undefined).map((n) => [n, r.headers[n]])) }));
  // Every request accepts something; only the ones that say so are compared.
  for (const m of mine) if (m.headers['accept'] === '*/*') delete m.headers['accept'];
  // A read whose answer nothing uses may be left out; a write never.
  const asked = new Set(mine.map((m) => m.request));
  expect(order(mine)).toEqual(order(browser.filter((b) => !b.request.startsWith('GET ') || asked.has(b.request))));

  if ('fails' in want) {
    expect(done).toMatchObject({ ok: false, beforeWrite: false });
    expect(done.reason).toMatch(want.fails);
    return;
  }
  expect(done.reason).toBeUndefined();
  expect(done.ok).toBe(true);
  // The offline check must agree with what the site saw.
  expect(difference).toBeUndefined();
  const warnings = (recipe.warnings ?? []).join('\n');
  if (want.warning) expect(warnings).toMatch(want.warning);
  else expect(warnings).toBe('');
}

describe('values that are easy to link wrong', () => {
  test.each(EASY_TO_LINK_WRONG.map((p) => [p.name, p] as const))('%s', async (_name, pair) => check(pair));
});

describe('kinds of site', () => {
  test.each(KINDS_OF_SITE.map((p) => [p.name, p] as const))('%s', async (_name, pair) => check(pair));
});
