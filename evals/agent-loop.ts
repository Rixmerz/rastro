// A model using the tools of an MCP server until it is done: the Messages API
// over plain fetch (one request shape does not justify a dependency), and what
// it cost. Nothing is ever taken out of the conversation or rewritten: thinking
// blocks are only valid in the conversation that produced them, and an
// append-only prefix is also what the prompt cache needs.

import type { Client } from '@modelcontextprotocol/client';

const API = 'https://api.anthropic.com/v1/messages';
const API_VERSION = '2026-10-21';
const MAX_TOKENS = 16_000;
const TRIES = 5;

type Block = { type: string; [key: string]: unknown };
interface Reply {
  content: Block[];
  stop_reason: string;
  stop_details?: { category?: string | null } | null;
  usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null };
}

export interface ModelOptions {
  apiKey: string;
  model: string;
  effort: string;
  maxTurns: number;
  /** Replaced by the tests. */
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export interface Usage {
  turns: number;
  calls: number;
  failedCalls: number;
  /** Input tokens at full price, written to the cache, and read from it. */
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}

export interface Finished {
  answer: string;
  /** Why it stopped, when it was not because the model had finished. */
  cut?: string;
  usage: Usage;
}

/** One request; waits and asks again when the API is busy, as its errors ask for. */
async function ask(body: unknown, opts: ModelOptions): Promise<Reply> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt++) {
    let failure: string;
    let wait = 1000 * 2 ** attempt;
    try {
      const res = await (opts.fetch ?? fetch)(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': opts.apiKey, 'anthropic-version': API_VERSION },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(600_000),
      });
      if (res.ok) return (await res.json()) as Reply;
      const { error } = (await res.json().catch(() => ({}))) as { error?: { type?: string; message?: string } };
      failure = `the API answered ${res.status} ${error?.type ?? ''}: ${error?.message ?? 'no detail'}`;
      if (res.status !== 408 && res.status !== 429 && res.status < 500) throw new Refused(failure);
      const after = Number(res.headers.get('retry-after'));
      if (after > 0) wait = after * 1000;
    } catch (err) {
      if (err instanceof Refused) throw err;
      failure = `the API could not be reached: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (attempt === TRIES) throw new Error(failure);
    await sleep(wait);
  }
}

/** An answer that asking again will not change. */
class Refused extends Error {}

/** An MCP tool result as the API takes it: text and pictures. */
function resultBlocks(content: Block[]): Block[] {
  return content.map((c) =>
    c.type === 'image' ? { type: 'image', source: { type: 'base64', media_type: c.mimeType, data: c.data } } : { type: 'text', text: typeof c.text === 'string' ? c.text : JSON.stringify(c) },
  );
}

/** Gives `prompt` to the model with every tool of `client` and lets it work. */
export async function runAgent(client: Client, prompt: string, opts: ModelOptions): Promise<Finished> {
  const { tools } = await client.listTools();
  const usage: Usage = { turns: 0, calls: 0, failedCalls: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  const messages: { role: 'user' | 'assistant'; content: string | Block[] }[] = [{ role: 'user', content: prompt }];
  // What every client puts in front of a model: the server's own instructions.
  const system = ['Do the task with the browser tools, then answer in one or two sentences. Nobody can answer questions while you work.', client.getInstructions() ?? ''].join('\n\n').trim();
  const request = {
    model: opts.model,
    max_tokens: MAX_TOKENS,
    output_config: { effort: opts.effort },
    cache_control: { type: 'ephemeral' },
    system,
    tools: tools.map((t) => ({ name: t.name, description: t.description ?? '', input_schema: t.inputSchema })),
  };

  let answer = '';
  while (usage.turns < opts.maxTurns) {
    // No server-side fallback model: it would answer for the one being measured.
    const reply = await ask({ ...request, messages }, opts);
    usage.turns++;
    usage.input += reply.usage.input_tokens;
    usage.output += reply.usage.output_tokens;
    usage.cacheRead += reply.usage.cache_read_input_tokens ?? 0;
    usage.cacheWrite += reply.usage.cache_creation_input_tokens ?? 0;
    answer = reply.content.flatMap((b) => (b.type === 'text' ? [String(b.text)] : [])).join('\n');
    if (reply.stop_reason === 'end_turn') return { answer, usage };
    if (reply.stop_reason !== 'tool_use') {
      const why = reply.stop_details?.category;
      return { answer, usage, cut: `stopped: ${reply.stop_reason}${typeof why === 'string' ? ` (${why})` : ''}` };
    }

    messages.push({ role: 'assistant', content: reply.content });
    // One at a time: there is one browser, and the order may matter.
    const results: Block[] = [];
    for (const use of reply.content.filter((b) => b.type === 'tool_use')) {
      usage.calls++;
      let content: Block[];
      let failed: boolean;
      try {
        const result = await client.callTool({ name: String(use.name), arguments: use.input as Record<string, unknown> });
        content = resultBlocks(result.content as Block[]);
        failed = result.isError === true;
      } catch (err) {
        content = [{ type: 'text', text: err instanceof Error ? err.message : String(err) }];
        failed = true;
      }
      if (failed) usage.failedCalls++;
      results.push({ type: 'tool_result', tool_use_id: use.id, content, ...(failed ? { is_error: true } : {}) });
    }
    messages.push({ role: 'user', content: results });
  }
  return { answer, usage, cut: `not done in ${opts.maxTurns} turns` };
}
