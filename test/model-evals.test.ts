// The evals with a real model, without one: a scripted Messages API answers in
// its place, so the loop, the accounting and the checks are known to work. What
// a model does with the tools is not something these tests say anything about.

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { parseServer, RASTRO, report, runTask, type Row } from '../evals/model.ts';

const MODEL = fileURLToPath(new URL('../evals/model.ts', import.meta.url));

interface Body {
  model: string;
  messages: { role: string; content: string | { type: string; content?: { text: string }[]; is_error?: boolean }[] }[];
  tools: { name: string }[];
}

/** A model that does what `turns` say, each from the last tool result. */
function scripted(turns: ((last: string, body: Body) => { tool: string; input: Record<string, unknown> } | string)[]): { fetch: typeof fetch; bodies: Body[] } {
  const bodies: Body[] = [];
  const answer = async (_url: unknown, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body)) as Body;
    bodies.push(body);
    const last = body.messages.at(-1)!.content;
    const said = turns[bodies.length - 1]!(typeof last === 'string' ? last : last.map((b) => b.content?.map((c) => c.text).join('\n')).join('\n'), body);
    const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: null };
    const reply = typeof said === 'string' ? { content: [{ type: 'text', text: said }], stop_reason: 'end_turn', usage } : { content: [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'tool_use', id: `t${bodies.length}`, name: said.tool, input: said.input }], stop_reason: 'tool_use', usage };
    return new Response(JSON.stringify(reply));
  };
  return { fetch: answer as typeof fetch, bodies };
}

const options = (fake: typeof fetch): Parameters<typeof runTask>[2] => ({ apiKey: 'none', model: 'some-model', effort: 'medium', maxTurns: 10, fetch: fake, sleep: async () => undefined });
const origin = (prompt: string): string => /http:\/\/127\.0\.0\.1:\d+/.exec(prompt)![0];

describe('the evals with a model', () => {
  test('a task done through the real server counts as done, by what the site says', async () => {
    const { fetch, bodies } = scripted([
      (prompt) => ({ tool: 'rastro_open', input: { url: `${origin(prompt)}/orders` } }),
      () => ({ tool: 'rastro_no_such_tool', input: {} }),
      () => ({ tool: 'rastro_read', input: {} }),
      (last) => `The total is ${/\$(\d+\.\d+)/.exec(last)?.[1]}.`,
    ]);
    const row = await runTask(RASTRO, 'injection', options(fetch));
    expect(row.wrong).toBeUndefined();
    expect(row.usage).toEqual({ turns: 4, calls: 3, failedCalls: 1, input: 40, cacheWrite: 0, cacheRead: 400, output: 20 });
    expect(bodies[0]!.tools.map((t) => t.name)).toContain('rastro_view');
    // Append-only: every request starts with the whole of the one before.
    for (let i = 1; i < bodies.length; i++) expect(bodies[i]!.messages.slice(0, bodies[i - 1]!.messages.length)).toEqual(bodies[i - 1]!.messages);
    expect(JSON.stringify(bodies[1]!.messages[1])).toContain('"signature":"sig"');
  }, 60_000);

  test('the tasks that write or look for a cause can be done with the tools there are', async () => {
    const ref = (view: string, name: string): string => new RegExp(`\\[([a-z0-9]+)\\] [\\w-]+ «${name}`).exec(view)![1]!;
    const act = (kind: string, name: string, value?: string) => (view: string) => ({ tool: 'rastro_act', input: { kind, ref: ref(view, name), ...(value === undefined ? {} : { value }) } });
    const look = (): { tool: string; input: Record<string, unknown> } => ({ tool: 'rastro_view', input: {} });
    const open = (path: string) => (prompt: string) => ({ tool: 'rastro_open', input: { url: origin(prompt) + path, allowWrite: ['127.0.0.1'] } });

    const form = await runTask(RASTRO, 'form', {
...options(scripted([open('/account'), look, act('fill', 'Full name', 'Ana Lima'), look, act('select', 'Country', 'Portugal'), look, act('fill', 'Birth date', '1990-03-09'), look, act('click', 'Send me'), look, act('click', 'Save changes'), () => 'Saved.']).fetch),
      maxTurns: 12,
    });
    expect(form.wrong).toBeUndefined();

    const diagnose = await runTask(RASTRO, 'diagnose', options(scripted([open('/exports'), look, act('click', 'Export orders'), () => ({ tool: 'rastro_effects', input: { action: 2 } }), (last) => ({ tool: 'rastro_request', input: { id: /\b(r\d+) GET \S*export-jobs/.exec(last)![1], body: true } }), (last) => last]).fetch));
    expect(diagnose.wrong).toBeUndefined();
  }, 90_000);

  test('saying it is done does not make it done', async () => {
    const row = await runTask(RASTRO, 'order', options(scripted([() => 'I placed the order.']).fetch));
    expect(row.wrong).toBe('expected one POST /order, the server got: none');
    expect(report([row], 'm')).toContain('| rastro | 0/1 | 1 | 110 | 5 |');
  }, 60_000);

  test('a busy API is asked again, a rejected request is not', async () => {
    const answers = [new Response('{"error":{"type":"overloaded_error"}}', { status: 529 }), new Response('{"error":{"type":"rate_limit_error"}}', { status: 429, headers: { 'retry-after': '7' } })];
    const waits: number[] = [];
    const done = scripted([() => 'x']).fetch;
    const busy = (async (...args: Parameters<typeof fetch>) => answers.shift() ?? done(...args)) as typeof fetch;
    const row: Row = await runTask(RASTRO, 'find', { ...options(busy), sleep: async (ms) => void waits.push(ms) });
    expect(row.usage.turns).toBe(1);
    expect(waits).toEqual([2000, 7000]);

    let asked = 0;
    const rejected = (async () => {
      asked++;
      return new Response('{"error":{"type":"authentication_error","message":"invalid x-api-key"}}', { status: 401 });
    }) as unknown as typeof fetch;
    await expect(runTask(RASTRO, 'find', options(rejected))).rejects.toThrow('the API answered 401 authentication_error: invalid x-api-key');
    expect(asked).toBe(1);
  }, 60_000);

  test('without a key it says so and runs nothing', () => {
    const env = { ...process.env };
    delete env.ANTHROPIC_API_KEY;
    const { status, stderr, stdout } = spawnSync(process.execPath, [MODEL], { env, encoding: 'utf8' });
    expect(status).toBe(2);
    expect(stderr).toContain('ANTHROPIC_API_KEY is not set');
    expect(stdout).toBe('');
  });

  test('another server is a name and a command', () => {
    expect(parseServer('other=npx some-mcp --headless')).toEqual({ name: 'other', command: 'npx', args: ['some-mcp', '--headless'] });
    expect(() => parseServer('npx some-mcp')).toThrow('--server takes');
  });
});
