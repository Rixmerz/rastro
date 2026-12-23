// A flood as an MCP task (extension io.modelcontextprotocol/tasks, protocol
// 2026-07-28), for clients that declare it: they get a handle, its progress as
// status, cancellation, and the map as the result. The crawl itself stays a
// detached process, so losing the task loses nothing: rastro_flood_status and
// rastro_flood_map read the same files for everybody else.

import type { ServerContext } from '@modelcontextprotocol/server';
import { InMemoryTaskStore, TasksExtension, type TaskToolResult } from '@modelcontextprotocol/server/ext/tasks';
import { floodStatus, runningPid, showFlood, stopFlood } from '../flood/commands.ts';

const POLL_MS = 2000;

export class FloodTasks {
  private readonly store = new InMemoryTaskStore();
  readonly extension = new TasksExtension(this.store, { defaultPollIntervalMs: POLL_MS });
  private readonly pollMs: number;
  private closing = false;

  constructor(pollMs = POLL_MS) {
    this.pollMs = pollMs;
  }

  /** The task that follows the flood already started under `name`. */
  async follow(ctx: ServerContext, name: string): Promise<TaskToolResult> {
    const created = await this.extension.create(ctx, { context: { flood: name } });
    void this.watch(created.taskId, name);
    return created;
  }

  private async watch(taskId: string, name: string): Promise<void> {
    const task = this.store.handle(taskId);
    // Only a cancellation stops the crawl. A client that hangs up also aborts
    // the signal, and its flood goes on like any detached one.
    task.signal.addEventListener('abort', () => void (this.closing || stopFlood(name)), { once: true });
    let last = 'starting';
    try {
      await task.status(last);
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, this.pollMs));
        if (task.signal.aborted) return;
        const status = statusOf(name);
        // No map yet and no process either: it died on the way up.
        if (status === undefined ? runningPid(name) === undefined : !status.running) break;
        const line = status?.line ?? last;
        if (line !== last) await task.status((last = line));
      }
      await task.complete({ content: [{ type: 'text', text: showFlood(name).text }] });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Cancelled or expired between two polls: nobody is waiting for this.
      await task.complete({ content: [{ type: 'text', text: `error: ${message}` }], isError: true }).catch(() => undefined);
    }
  }

  close(): void {
    this.closing = true;
    this.store.close();
  }
}

/** Undefined until the crawl has written its first map. */
function statusOf(name: string): { running: boolean; line: string } | undefined {
  try {
    const { text, running } = floodStatus(name);
    return { running, line: text.split('\n')[0]! };
  } catch {
    return undefined;
  }
}
