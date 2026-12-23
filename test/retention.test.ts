import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { sessionPaths } from '../src/core/paths.ts';
import { BodyStore } from '../src/store/bodies.ts';
import { TraceStore } from '../src/store/db.ts';
import { collectGarbage, parseAge, pruneToSize, purgeSession } from '../src/store/retention.ts';

const DAY = 86_400_000;
let home: string;
let before: string | undefined;

beforeEach(() => {
  before = process.env.RASTRO_HOME;
  home = mkdtempSync(join(tmpdir(), 'rastro-gc-'));
  process.env.RASTRO_HOME = home;
});
afterEach(() => {
  if (before === undefined) delete process.env.RASTRO_HOME;
  else process.env.RASTRO_HOME = before;
  rmSync(home, { recursive: true, force: true });
});

/** A session of `count` actions, each with a 100 KB answer of its own. */
function record(session: string, count: number): void {
  const paths = sessionPaths(session);
  const store = TraceStore.open(paths.db);
  const bodies = new BodyStore(paths.bodies);
  for (let id = 1; id <= count; id++) {
    const t = id * 1000;
    store.addAction({ id: store.nextActionId(), source: 'agent', kind: 'click', tabId: 't1', secret: false, t0: t, t1: t + 100, urlBefore: 'http://shop.test/' });
    const bodyHash = bodies.put(Buffer.alloc(100_000, `${String(id)} `)).hash;
    store.upsertRequest({
      id: `r${String(id)}`, cdpId: `c${String(id)}`, tabId: 't1', t: t + 10, method: 'GET', url: `http://shop.test/${String(id)}`, resourceType: 'fetch', bodyHash,
      initiator: { type: 'script', stackHasInterval: false }, requestHeaders: {}, timing: { startMs: t + 10 }, origin: 'page', isNavigation: false, actionId: id, bucket: 'attributed',
    });
  }
  store.close();
  mkdirSync(paths.profile, { recursive: true });
  writeFileSync(join(paths.profile, 'Cookies'), 'login');
}

test('a trace over its cap loses its oldest details, not its history', () => {
  record('big', 60);
  const paths = sessionPaths('big');
  const store = TraceStore.open(paths.db);
  const bodies = new BodyStore(paths.bodies);
  const kept = store.requests({}).at(-1)!;
  const first = pruneToSize(store, bodies, 4_000_000)!;
  expect(first).toBeGreaterThan(1);
  expect(store.usedBytes() + bodies.usedBytes()).toBeLessThanOrEqual(4_000_000);
  expect(store.actions({})).toHaveLength(60);
  expect(store.requests({ actionId: first - 1 })).toHaveLength(0);
  expect(store.requests({ actionId: first })).toHaveLength(1);
  expect(bodies.read(kept.bodyHash!)).not.toBeNull();
  // The last actions are never dropped, however small the cap.
  pruneToSize(store, bodies, 1);
  expect(store.requests({})).toHaveLength(20);
  store.close();
});

test('gc removes old traces and keeps the login, the recent and the running', () => {
  for (const s of ['old', 'running']) record(s, 1);
  const later = Date.now() + 31 * DAY;
  const opts = { olderThanMs: 30 * DAY, maxBytes: 1e9, running: new Set(['running']) };
  expect(collectGarbage(opts)).toEqual([]);
  expect(collectGarbage({ ...opts, now: later, dryRun: true })).toMatchObject([{ session: 'old', what: 'removed' }]);
  expect(existsSync(sessionPaths('old').db)).toBe(true);
  collectGarbage({ ...opts, now: later });
  expect(existsSync(sessionPaths('old').db)).toBe(false);
  expect(existsSync(join(sessionPaths('old').profile, 'Cookies'))).toBe(true);
  expect(existsSync(sessionPaths('running').db)).toBe(true);
});

test('purge removes everything of one session only', () => {
  record('a', 1);
  record('b', 1);
  expect(purgeSession('a')).toBeGreaterThan(100);
  expect(existsSync(dirname(sessionPaths('a').db))).toBe(false);
  expect(existsSync(sessionPaths('a').profile)).toBe(false);
  expect(existsSync(sessionPaths('b').db)).toBe(true);
  expect(() => purgeSession('a')).toThrow('no session a');
});

test('ages', () => {
  expect(parseAge('7d')).toBe(7 * DAY);
  expect(parseAge('30m')).toBe(1_800_000);
  expect(() => parseAge('soon')).toThrow('cannot read the age');
});
