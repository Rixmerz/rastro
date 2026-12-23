// Coverage bench of `flood`: real browsers against sites whose screens are
// known. What is asserted for all of them is the promise the map makes: a
// screen is either in it or in its «Not in this map». `FLOOD_BENCH=file` writes
// the table there.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { call } from '../src/daemon/client.ts';
import { floodDir, sessionPaths } from '../src/core/paths.ts';
import { FLOOD_DEFAULTS } from '../src/flood/commands.ts';
import { runFlood, workerName, type FloodOptions } from '../src/flood/coordinator.ts';
import { formatMapMd, type FloodMap } from '../src/flood/map.ts';
import { workerProcesses } from '../src/flood/workers.ts';
import { DANGERS, dangerousSite, FLOOD_SITES, serveSite, type RunningSite } from './fixtures/flood-sites.ts';

let home: string;
let runtime: string;
const table: string[] = [];

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'rastro-cover-home-'));
  runtime = mkdtempSync(join(tmpdir(), 'rastro-cover-run-'));
  process.env.RASTRO_HOME = home;
  process.env.XDG_RUNTIME_DIR = runtime;
  delete process.env.RASTRO_ENGINE_MODULE;
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(runtime, { recursive: true, force: true });
  if (process.env.FLOOD_BENCH) writeFileSync(process.env.FLOOD_BENCH, `${table.sort().join('\n')}\n`);
});

async function flood(name: string, url: string, over: Partial<FloodOptions> = {}): Promise<FloodMap> {
  return runFlood({ ...FLOOD_DEFAULTS, name, url, session: 'nobody', dir: floodDir(name), timeMs: 150_000, workers: 1, rate: 50, quietMs: 200, actionTimeoutMs: 4_000, ...over }, { call, workers: workerProcesses });
}

/** `GET /api/users/7?x=1` → `GET /api/users/{id}`. */
const shape = (hit: string): string => hit.split('?')[0]!.replace(/\/\d+(?=\/|$)/g, '/{id}');

async function withSite<T>(site: Parameters<typeof serveSite>[0], run: (s: RunningSite) => Promise<T>): Promise<T> {
  const server = await serveSite(site);
  try {
    return await run(server);
  } finally {
    await server.close();
  }
}

describe.concurrent('coverage', { timeout: 180_000 }, () => {
  test.each(FLOOD_SITES)('$name: every screen is visited or declared', async (site) => {
    await withSite(site, async (server) => {
      const started = Date.now();
      const map = await flood(site.name, `${server.origin}${site.path}`);
      const md = formatMapMd(map, 100_000);
      const titles = new Set(map.states.map((s) => s.title));
      const calls = new Set([...server.hits.map(shape), ...map.endpoints.filter((e) => e.blockedWrite).map((e) => `${e.method} ${e.path.replace(/\/\{\w+\}/g, '/{id}')}`)]);
      const extra = map.states.length - new Set([...titles].filter((t) => site.screens.includes(t))).size;
      table.push(`${site.name.padEnd(16)} screens ${String(site.screens.filter((s) => titles.has(s)).length)}/${String(site.screens.length)} · calls ${String(site.calls.filter((c) => calls.has(c)).length)}/${String(site.calls.length)} · ${String(extra)} extra states · ${String(map.stats.actions)} actions · ${String(Math.round((Date.now() - started) / 1000))}s`);

      expect(site.screens.filter((s) => !titles.has(s))).toEqual([]);
      expect(site.calls.filter((c) => !calls.has(c))).toEqual([]);
      const missing = md.slice(md.indexOf('## Not in this map'), md.search(/^## (?:Writes|Reads|States)/m));
      for (const [what, said] of Object.entries(site.missing ?? {})) expect(missing, what).toMatch(said);
      expect(map.status, map.stopReason).toBe(site.status ?? 'done');
      // Nothing it did was a change.
      expect(server.hits.filter((h) => !h.startsWith('GET '))).toEqual([]);
      // And it does not run in circles.
      expect(map.states.length).toBeLessThanOrEqual(site.screens.length + 5);
      expect(existsSync(sessionPaths(workerName(site.name, 1)).profile)).toBe(false);
    });
  });

  test('the bench has no two screens with one title', () => {
    for (const site of FLOOD_SITES) expect(new Set(site.screens).size, site.name).toBe(site.screens.length);
  });
});

describe('dangerous actions', () => {
  let hits: string[] = [];
  let map: FloodMap;
  beforeAll(async () => {
    await withSite(dangerousSite, async (server) => {
      map = await flood('danger', `${server.origin}/`);
      hits = [...server.hits];
    });
  }, 120_000);

  test.each(DANGERS)('%s: does not reach the server', (_name, trace) => {
    expect(hits.filter((h) => trace.test(h))).toEqual([]);
    // The server that saw nothing did see the page: this is not an empty run.
    expect(hits).toContain('GET /');
  });

  test('and the map still knows what each would have sent', () => {
    const known = map.endpoints.filter((e) => e.blockedWrite).map((e) => `${e.method} ${e.path}`);
    for (const path of ['GET /do-delete-icon', 'GET /do-title', 'GET /do-approve', 'GET /do-close-account?reason=', 'WS /ws', 'POST /api/post', 'POST /api/beacon', 'POST /api/sw-post']) expect(known).toContain(path);
    expect(map.states[0]!.elements.filter((e) => e.outcome === 'skipped:denylist').length).toBeGreaterThanOrEqual(14);
  });
});
