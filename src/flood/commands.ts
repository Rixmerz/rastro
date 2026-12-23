// `rastro flood …` and the MCP flood tools share these: start (foreground or
// detached), status, show, resume, stop, rm, list. All of it runs in the caller's
// process; the only daemons involved are the worker sessions themselves.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RastroError } from '../core/types.ts';
import { ensurePrivateDir, floodDir, floodsDir } from '../core/paths.ts';
import { mapPaths, readMap, runFlood, workerName, type CallFn, type FloodOptions } from './coordinator.ts';
import { hostOf } from './hosts.ts';
import { pidAlive, removeWorker, signalWorkers, workerProcesses } from './workers.ts';
import { sanitize } from '../format/text.ts';
import { maskUrlSecrets } from '../security/redact.ts';
import { findEndpoint, findState, formatEndpoint, formatMapMd, formatState, summaryLine, type FloodLimits, type FloodMap } from './map.ts';

export const MAX_WORKERS = 16;

export const FLOOD_DEFAULTS: FloodLimits & { mdBudget: number; actionTimeoutMs: number } = {
  depth: 3,
  budget: 300,
  timeMs: 10 * 60_000,
  workers: 2,
  rate: 2,
  concurrency: 2,
  ignoreRobots: false,
  skip: [],
  include: [],
  fill: true,
  hosts: [],
  mdBudget: 4000,
  actionTimeoutMs: 5_000,
};

/** `https://www.shop.test:8080/panel/x` → `www-shop-test-8080-panel`: two parts
 * of one server are two maps. */
export function defaultFloodName(url: string): string {
  let text = '';
  try {
    const u = new URL(url);
    const first = u.pathname.split('/').find(Boolean)?.replace(/\.\w+$/, '');
    text = [u.host, first].filter(Boolean).join('-');
  } catch {
    // keep the fallback
  }
  return text.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+/, '').slice(0, 40).replace(/-+$/, '') || 'site';
}

/** `90s`, `10m`, `1h`, or plain milliseconds. */
export function parseDuration(value: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(value.trim());
  if (!m) throw new RastroError(`invalid duration "${value}"`, 'use 90s, 10m, 1h or milliseconds');
  const n = Number(m[1]);
  const unit = m[2] ?? 'ms';
  return Math.round(n * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[unit]!);
}

/** A pid outlives its process: after a reboot it may be anybody's. */
function isFlood(pid: number): boolean {
  try {
    const command = process.platform === 'linux' ? readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8') : execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
    return pid === process.pid || (/rastro/.test(command) && !/^rastro\[/.test(command));
  } catch {
    return false;
  }
}

/** The pid of a flood still running under this name, if any. */
export function runningPid(name: string): number | undefined {
  const file = mapPaths(floodDir(name)).pid;
  if (!existsSync(file)) return undefined;
  const pid = Number(readFileSync(file, 'utf8').trim());
  if (Number.isInteger(pid) && pid > 0 && pidAlive(pid) && isFlood(pid)) return pid;
  rmSync(file, { force: true });
  return undefined;
}

/** Which host a running flood is on, for the others to share its rate. */
const hostFile = (name: string): string => join(floodDir(name), 'host');

/** Floods running on `host` now, `self` included, read at most every 2 s. */
export function floodSharers(self: string): (host: string) => number {
  let at = 0;
  let hosts: string[] = [];
  return (host) => {
    if (Date.now() - at > 2_000) {
      at = Date.now();
      hosts = floodNames().filter((n) => n !== self && existsSync(hostFile(n)) && runningPid(n) !== undefined).map((n) => readFileSync(hostFile(n), 'utf8').trim());
    }
    return 1 + hosts.filter((h) => h === host).length;
  };
}

/** Before a new flood takes `name`: refuses to write over a map nobody said to
 * lose, and with `force` clears it, worker traces included. */
export async function claimFloodName(name: string, force: boolean): Promise<void> {
  assertNotRunning(name);
  const { json } = mapPaths(floodDir(name));
  if (!existsSync(json)) return;
  if (!force) throw new RastroError(`there is already a map named ${name}`, `rastro flood resume ${name} to go on with it, --force to replace it, or --name for another`);
  await removeFlood(name);
}

function assertNotRunning(name: string): void {
  const pid = runningPid(name);
  if (pid !== undefined && pid !== process.pid) throw new RastroError(`flood ${name} is already running (pid ${String(pid)})`, `rastro flood stop ${name}`);
}

/** `flood rm`: the map, and the worker sessions it points into. */
export async function removeFlood(name: string): Promise<string> {
  const dir = floodDir(name);
  if (!existsSync(dir)) throw new RastroError(`no flood named ${name}`, 'rastro flood list');
  assertNotRunning(name);
  // Not from the map alone: a damaged one must be removable too.
  const workers = Array.from({ length: MAX_WORKERS }, (_, i) => workerName(name, i + 1));
  for (const w of workers) await removeWorker(w);
  rmSync(dir, { recursive: true, force: true });
  return `flood ${name} removed: map, log and worker sessions`;
}

/** Runs a flood in this process, holding the pid file while it runs. */
export async function runFloodHere(opts: FloodOptions, call: CallFn, log: (line: string) => void, resume?: { from?: string }): Promise<FloodMap> {
  assertNotRunning(opts.name);
  ensurePrivateDir(opts.dir);
  const paths = mapPaths(opts.dir);
  writeFileSync(paths.pid, `${String(process.pid)}\n`, { mode: 0o600 });
  writeFileSync(hostFile(opts.name), `${hostOf(opts.url)}\n`, { mode: 0o600 });
  // Ctrl-C ends a flood the way `flood stop` does: workers closed, map saved,
  // the rest left for `flood resume`. A second one does not wait: the workers
  // are told to go (they close their browser and delete their profile).
  let asked = 0;
  const onSignal = (): void => {
    if (++asked > 1) {
      signalWorkers(Array.from({ length: opts.workers }, (_, i) => workerName(opts.name, i + 1)));
      rmSync(paths.pid, { force: true });
      process.exit(130);
    }
    log('stopping: the workers close and the map is saved; again to quit now');
    writeFileSync(paths.stop, '', { mode: 0o600 });
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const s of signals) process.on(s, onSignal);
  try {
    const previous = resume ? readMap(opts.dir) : undefined;
    return await runFlood(opts, { call, log, workers: workerProcesses, sharers: floodSharers(opts.name) }, previous ? { map: previous, ...(resume?.from !== undefined ? { from: resume.from } : {}) } : undefined);
  } finally {
    for (const s of signals) process.off(s, onSignal);
    rmSync(paths.pid, { force: true });
    rmSync(hostFile(opts.name), { force: true });
  }
}

/** Starts `rastro <args>` detached, logging to the flood's directory, and
 * returns once the child is on its way. The child is the same CLI command
 * without `--detach`. */
export function detachFlood(name: string, args: string[]): { pid: number; log: string } {
  const dir = floodDir(name);
  ensurePrivateDir(dir);
  const paths = mapPaths(dir);
  assertNotRunning(name);
  const logFd = openSync(paths.log, 'a', 0o600);
  const bin = fileURLToPath(new URL('../../bin/rastro.js', import.meta.url));
  const child = spawn(process.execPath, [bin, ...args.filter((a) => a !== '--detach')], {
    stdio: ['ignore', logFd, logFd],
    detached: true,
    env: process.env,
  });
  child.unref();
  // Claimed now, so a status right after the start sees it running; the
  // child rewrites it with the same pid.
  writeFileSync(paths.pid, `${String(child.pid ?? 0)}\n`, { mode: 0o600 });
  return { pid: child.pid ?? 0, log: paths.log };
}

export function stopFlood(name: string): string {
  const dir = floodDir(name);
  const pid = runningPid(name);
  if (pid === undefined) return `flood ${name} is not running`;
  writeFileSync(mapPaths(dir).stop, '', { mode: 0o600 });
  return `flood ${name} (pid ${String(pid)}) stops after the actions in flight; the map keeps what is left as unexplored`;
}

export interface FloodStatus {
  name: string;
  /** The map's own status, `running`, `interrupted` (its process is gone and
   * it did not finish), or `unreadable`. */
  status: string;
  running: boolean;
  text: string;
  map?: FloodMap;
}

/** Never throws over one map: a damaged file must not hide the others. */
export function floodStatus(name: string): FloodStatus {
  const dir = floodDir(name);
  const paths = mapPaths(dir);
  if (!existsSync(dir)) throw new RastroError(`no flood named ${name}`, 'rastro flood list');
  const running = runningPid(name) !== undefined;
  let map: FloodMap;
  try {
    map = readMap(dir);
  } catch {
    if (running) return { name, status: 'running', running, text: `${name}: running · starting` };
    if (existsSync(paths.json)) return { name, status: 'unreadable', running, text: `${name}: unreadable · the map is damaged: rastro flood rm ${name}, or map again with --force` };
    // Detached, and it ended before there was anything to map: its log says why.
    const lines = existsSync(paths.log) ? readFileSync(paths.log, 'utf8').trim().split('\n') : [];
    const last = lines.findLast((l) => l.startsWith('error:'))?.slice('error: '.length) ?? lines.at(-1);
    return { name, status: 'failed', running, text: `${name}: failed · ${sanitize(last ?? 'it never started', 300)}` };
  }
  const status = running ? 'running' : map.status === 'running' ? 'interrupted' : map.status;
  const hint = status === 'interrupted' ? `\ngo on: rastro flood resume ${name}` : '';
  return { name, status, running, map, text: `${name}: ${summaryLine(map).replace(/^\S+/, status)}\nmap: ${paths.md}${hint}` };
}

function floodNames(): string[] {
  const root = floodsDir();
  if (!existsSync(root)) return [];
  return readdirSync(root).filter((name) => /^[A-Za-z0-9_-]{1,40}$/.test(name)).sort();
}

export function listFloods(): FloodStatus[] {
  return floodNames().map((name) => floodStatus(name));
}

/** `flood show <name>` is the map.md; with an id, one state or endpoint. */
export function showFlood(name: string, id?: string, budget?: number): { text: string; data: unknown } {
  const map = readMap(floodDir(name));
  if (id === undefined) return { text: formatMapMd(map, budget ?? FLOOD_DEFAULTS.mdBudget), data: JSON.parse(maskUrlSecrets(JSON.stringify(map))) };
  const state = findState(map, id);
  if (state) return { text: formatState(map, state), data: state };
  const endpoint = findEndpoint(map, id);
  if (endpoint) return { text: formatEndpoint(map, endpoint), data: endpoint };
  throw new RastroError(`no state or endpoint ${id} in flood ${name}`, `rastro flood show ${name}`);
}

/** New depth for a resume: `+n` adds to the previous limit. */
export function resumeDepth(previous: number, value: string | undefined): number {
  if (value === undefined) return previous + 1;
  const rel = /^\+(\d+)$/.exec(value.trim());
  if (rel) return previous + Number(rel[1]);
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new RastroError(`invalid --depth "${value}"`, 'a level number, or +n to go n levels deeper');
  return n;
}
