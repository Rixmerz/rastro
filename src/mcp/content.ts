// Turns what a daemon answers into an MCP tool result: text within a limit
// with a way to read the rest, links to files, an image for a screenshot, and
// the same outcome as data for the program around the model.

import { readFileSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { cutAt, INLINE_CHARS, previewOf } from '../format/bound.ts';
import { spill } from '../store/spill.ts';
import { RastroError, type EffectSummary, type RpcResult } from '../core/types.ts';

type Content = CallToolResult['content'];

/** Past this a picture is only linked: the model APIs refuse it anyway. */
const MAX_IMAGE_BYTES = 3_500_000;

function mimeTypeFor(path: string): string {
  switch (extname(path).toLowerCase()) {
    case '.har':
    case '.json':
      return 'application/json';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.html':
      return 'text/html';
    case '.txt':
      return 'text/plain';
    case '.yaml':
      return 'application/yaml';
    case '.zip':
      return 'application/zip';
    default:
      return 'application/octet-stream';
  }
}

function resourceLink(path: string): Content[number] {
  // pathToFileURL, not a template: a space or a # in the path names another file.
  return { type: 'resource_link', uri: pathToFileURL(path).href, name: basename(path), mimeType: mimeTypeFor(path) };
}

/** Text (cut past the limit, with the call that reads on) plus a link per file. */
export function buildContent(session: string, tool: string, result: RpcResult, limit = INLINE_CHARS): Content {
  const content: Content = [];
  if (result.text.length <= limit) {
    content.push({ type: 'text', text: result.text });
  } else {
    const file = spill(session, tool, result.text);
    const start = cutAt(result.text, limit);
    content.push({
      type: 'text',
      text: `${start}\n… output truncated at ${String(start.length)} of ${String(result.text.length)} characters; read on: rastro_read saved="${basename(file)}" from=${String(start.length + 1)}`,
    });
    content.push(resourceLink(file));
  }
  for (const file of result.files ?? []) content.push(resourceLink(file));
  return content;
}

/** A screenshot as a picture the model sees, not a path it may not reach. */
export function imageContent(result: RpcResult): Content {
  const file = result.files?.[0];
  if (file === undefined) return [{ type: 'text', text: result.text }];
  const bytes = statSync(file).size;
  if (bytes > MAX_IMAGE_BYTES) {
    return [{ type: 'text', text: `the screenshot is ${(bytes / 1e6).toFixed(1)} MB, too big to show; take it without full, or open the file` }, resourceLink(file)];
  }
  return [{ type: 'image', data: readFileSync(file).toString('base64'), mimeType: mimeTypeFor(file) }, resourceLink(file)];
}

export function errorResult(err: unknown): CallToolResult {
  const message = err instanceof Error ? err.message : String(err);
  const hint = err instanceof RastroError && err.hint !== undefined ? `\nhint: ${err.hint}` : '';
  return { content: [{ type: 'text', text: `error: ${message}${hint}` }], isError: true };
}

// ---------------------------------------------------------------------------
// The outcome of an action as data. `summary` repeats the line of the text
// answer on purpose: some clients hand the model only this half.
// ---------------------------------------------------------------------------

const outcomeShape = z.object({
  session: z.string(),
  summary: z.string(),
  action: z.number().optional(),
  navigatedTo: z.string().optional(),
  requests: z.number().optional(),
  failed: z.array(z.object({ status: z.union([z.number(), z.string()]), count: z.number() })).optional(),
  blockedWrites: z.array(z.string()).optional(),
  otherWrites: z.array(z.string()).optional(),
  dialogs: z.array(z.string()).optional(),
  tabsOpened: z.array(z.string()).optional(),
  downloads: z.array(z.string()).optional(),
  blocked: z.string().optional(),
});

export type ActionOutcome = z.infer<typeof outcomeShape>;

const outcomeJson = {
  type: 'object',
  properties: {
    session: { type: 'string' },
    summary: { type: 'string' },
    action: { type: 'number' },
    navigatedTo: { type: 'string' },
    requests: { type: 'number' },
    failed: { type: 'array' },
    blockedWrites: { type: 'array' },
    otherWrites: { type: 'array' },
    dialogs: { type: 'array' },
    tabsOpened: { type: 'array' },
    downloads: { type: 'array' },
    blocked: { type: 'string' },
  },
  required: ['session', 'summary'],
};

/** Advertised by hand: the generated one is three times as long. */
export const ACTION_OUTPUT = {
  '~standard': {
    version: 1 as const,
    vendor: 'rastro',
    jsonSchema: { input: () => outcomeJson, output: () => outcomeJson },
    validate: (value: unknown) => {
      const parsed = outcomeShape.safeParse(value);
      return parsed.success ? { value: parsed.data } : { issues: parsed.error.issues.map((i) => ({ message: i.message })) };
    },
  },
};

const MAX_LISTED = 20;

/** Only what happened: an absent field means none. */
export function actionOutcome(session: string, result: RpcResult): ActionOutcome {
  const data = (result.data ?? {}) as { action?: unknown; summary?: Partial<EffectSummary> };
  const out: ActionOutcome = { session, summary: previewOf(result.text) };
  if (typeof data.action === 'number') out.action = data.action;
  const s = typeof data.summary === 'object' && data.summary !== null ? data.summary : {};
  if (s.navigatedTo !== undefined) out.navigatedTo = s.navigatedTo.slice(0, 500);
  if (s.requests !== undefined) out.requests = s.requests;
  if (s.failed !== undefined && s.failed.length > 0) out.failed = s.failed;
  if (s.blocked !== undefined) out.blocked = s.blocked;
  for (const key of ['blockedWrites', 'otherWrites', 'dialogs', 'tabsOpened', 'downloads'] as const) {
    const list = s[key];
    if (list !== undefined && list.length > 0) out[key] = list.slice(0, MAX_LISTED);
  }
  return out;
}
