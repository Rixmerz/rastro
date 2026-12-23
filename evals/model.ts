// How well a real model does browser tasks with Rastro, and what it costs in
// turns and tokens; with `--server`, next to any other MCP browser server.
//
//   ANTHROPIC_API_KEY=… node evals/model.ts
//   … --server other="npx some-browser-mcp --headless" --runs 3 --task order
//
// It spends money, so it is not part of `pnpm evals` nor of any test: the
// tests run the same code against a scripted API.

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { removeTree } from '../src/core/remove-tree.ts';
import { runAgent, type Finished, type ModelOptions } from './agent-loop.ts';
import { startTaskSite } from './task-site.ts';

const DEFAULT_MODEL = 'claude-opus-5-6';
const BIN = fileURLToPath(new URL('../bin/rastro.js', import.meta.url));

export interface ServerSpec {
  name: string;
  command: string;
  args: string[];
}

export interface Row extends Finished {
  server: string;
  task: string;
  /** Undefined when the task was done. */
  wrong?: string;
  seconds: number;
}

export const RASTRO: ServerSpec = { name: 'rastro', command: process.execPath, args: [BIN, 'mcp'] };

/** `name=command arg arg`. */
export function parseServer(text: string): ServerSpec {
  const m = /^([\w.-]+)=(\S.*)$/.exec(text.trim());
  if (!m) throw new Error(`--server takes name="command arg …", got "${text}"`);
  const [command, ...args] = m[2]!.split(/\s+/);
  return { name: m[1]!, command: command!, args };
}

/** One task on a fresh site, with a fresh server process and an empty home. */
export async function runTask(server: ServerSpec, name: string, model: ModelOptions): Promise<Row> {
  const { site, tasks } = await startTaskSite();
  const task = tasks.find((t) => t.name === name);
  const home = mkdtempSync(join(tmpdir(), 'rme-'));
  const client = new Client({ name: 'rastro-model-evals', version: '0.0.0' });
  const started = Date.now();
  try {
    if (!task) throw new Error(`no task "${name}", there are: ${tasks.map((t) => t.name).join(', ')}`);
    // The server under test has no business with the key.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && k !== 'ANTHROPIC_API_KEY')) as Record<string, string>;
    await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...env, RASTRO_HOME: home, XDG_RUNTIME_DIR: home }, cwd: home, stderr: 'ignore' }));
    const finished = await runAgent(client, `The site is ${site.origin}. You may change things on it (host 127.0.0.1) when the task needs it.\n\n${task.prompt}`, model);
    const wrong = finished.cut ?? task.check(finished.answer, site);
    return { ...finished, server: server.name, task: name, ...(wrong === undefined ? {} : { wrong }), seconds: (Date.now() - started) / 1000 };
  } finally {
    // Rastro's browser outlives the MCP server on purpose; nobody wants this one.
    await client.callTool({ name: 'rastro_close', arguments: {} }).catch(() => undefined);
    await client.close().catch(() => undefined);
    await site.close();
    removeTree(home);
  }
}

export function report(rows: Row[], model: string): string {
  const lines = [`model: ${model}`, '', '| server | task | done | turns | calls (failed) | input | cache write | cache read | output | s |', '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'];
  const cells = (r: Row): string => {
    const u = r.usage;
    return `${u.turns} | ${u.calls} (${u.failedCalls}) | ${u.input} | ${u.cacheWrite} | ${u.cacheRead} | ${u.output} | ${r.seconds.toFixed(0)}`;
  };
  for (const r of rows) lines.push(`| ${r.server} | ${r.task} | ${r.wrong === undefined ? 'yes' : `no: ${r.wrong.replace(/[|\n]/g, ' ')}`} | ${cells(r)} |`);
  lines.push('', '| server | done | turns | tokens in | tokens out |', '| --- | ---: | ---: | ---: | ---: |');
  for (const server of new Set(rows.map((r) => r.server))) {
    const mine = rows.filter((r) => r.server === server);
    const sum = (of: (r: Row) => number): number => mine.reduce((n, r) => n + of(r), 0);
    lines.push(
      `| ${server} | ${mine.filter((r) => r.wrong === undefined).length}/${mine.length} | ${sum((r) => r.usage.turns)} | ${sum((r) => r.usage.input + r.usage.cacheWrite + r.usage.cacheRead)} | ${sum((r) => r.usage.output)} |`,
    );
  }
  return lines.join('\n');
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      model: { type: 'string', default: process.env.RASTRO_EVAL_MODEL ?? DEFAULT_MODEL },
      effort: { type: 'string', default: 'medium' },
      server: { type: 'string', multiple: true, default: [] },
      task: { type: 'string', multiple: true, default: ['order', 'form', 'find', 'injection', 'diagnose'] },
      runs: { type: 'string', default: '1' },
      'max-turns': { type: 'string', default: '30' },
      out: { type: 'string' },
    },
  });
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    process.stderr.write('ANTHROPIC_API_KEY is not set: this eval asks a real model and costs money, so nothing was run\n  `pnpm evals` needs no key\n');
    return 2;
  }
  const runs = Number(values.runs);
  const maxTurns = Number(values['max-turns']);
  if (!(Number.isInteger(runs) && runs > 0 && Number.isInteger(maxTurns) && maxTurns > 0)) throw new Error('--runs and --max-turns take a whole number above 0');
  const servers = [RASTRO, ...values.server.map(parseServer)];
  const rows: Row[] = [];
  for (let run = 0; run < runs; run++) {
    for (const task of values.task) {
      for (const server of servers) {
        const row = await runTask(server, task, { apiKey, model: values.model, effort: values.effort, maxTurns });
        rows.push(row);
        process.stderr.write(`${server.name} ${task}: ${row.wrong ?? 'done'}\n`);
      }
    }
  }
  process.stdout.write(`${report(rows, values.model)}\n`);
  if (values.out !== undefined) writeFileSync(values.out, `${JSON.stringify(rows, null, 2)}\n`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => (process.exitCode = code),
    (err: unknown) => {
      process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
