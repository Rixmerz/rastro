// The worker sessions as processes: a flood must leave none behind, nor the
// profile that holds a copy of the person's cookies. Their traces stay, they
// are what `flood show` points into.

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { sessionPaths } from '../core/paths.ts';
import { call } from '../daemon/client.ts';

export interface WorkerProcesses {
  /** Before a flood: no leftover of a killed one under this name. */
  prepare(name: string): Promise<void>;
  /** Closes the worker, by force if it does not answer, and deletes its profile. */
  dispose(name: string): Promise<void>;
}

export function daemonPid(name: string): number | undefined {
  const file = sessionPaths(name).pid;
  if (!existsSync(file)) return undefined;
  const pid = Number(readFileSync(file, 'utf8').trim());
  return Number.isInteger(pid) && pid > 1 && isDaemon(pid, name) ? pid : undefined;
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Pids are reused. Where `/proc` can tell, only a daemon of this session is one. */
function isDaemon(pid: number, name: string): boolean {
  if (!pidAlive(pid)) return false;
  try {
    const title = readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8');
    // The daemon renames itself, in as many bytes as its command line had.
    const renamed = /^rastro\[([\w-]*)/.exec(title)?.[1];
    return renamed !== undefined ? renamed !== '' && name.startsWith(renamed) : title.includes('daemon') && title.split('\0').includes(name);
  } catch {
    return process.platform !== 'linux';
  }
}

async function gone(pid: number, ms: number): Promise<boolean> {
  for (const until = Date.now() + ms; Date.now() < until; ) {
    if (!pidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !pidAlive(pid);
}

/** SIGTERM closes the browser in order; a daemon that ignores it is stuck, and
 * its browser goes with the pipe that ties them. */
async function terminate(pid: number): Promise<void> {
  for (const [signal, ms] of [['SIGTERM', 6_000], ['SIGKILL', 2_000]] as const) {
    try {
      process.kill(pid, signal);
    } catch {
      return;
    }
    if (await gone(pid, ms)) return;
  }
}

function deleteProfile(name: string): void {
  const { profile, socket } = sessionPaths(name);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(socket, { force: true });
}

export const workerProcesses: WorkerProcesses = {
  async prepare(name) {
    const pid = daemonPid(name);
    if (pid !== undefined) await terminate(pid);
    deleteProfile(name);
  },
  async dispose(name) {
    const pid = daemonPid(name);
    if (pid !== undefined) {
      // The map cites these traces, bodies included: they stay, without credentials.
      await call(name, 'close', { bodies: 'mask' }, { spawn: false, timeoutMs: 60_000 }).catch(() => undefined);
      if (!(await gone(pid, 4_000))) await terminate(pid);
    }
    deleteProfile(name);
  },
};

/** For a second Ctrl-C: tells every worker to go without waiting for any. */
export function signalWorkers(names: string[]): void {
  for (const name of names) {
    const pid = daemonPid(name);
    if (pid !== undefined) process.kill(pid, 'SIGTERM');
  }
}

/** `flood rm`: everything a worker left, traces included. */
export async function removeWorker(name: string): Promise<void> {
  await workerProcesses.dispose(name);
  rmSync(sessionPaths(name).root, { recursive: true, force: true });
}
