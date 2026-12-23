// Tool input schemas: strict, so a mistyped argument fails instead of being
// ignored, with a one-line error, and advertised without the keywords that
// only cost tokens (every connected agent pays for every tool's schema).

import { z } from 'zod';
import type { StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import { describeIssues } from '../core/params.ts';

export type Shape = Record<string, z.ZodTypeAny>;

/** The MCP behaviour hints, all four, always: clients decide from them what
 * runs without asking, and a missing one reads as "destructive". */
export interface Annotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

/** Looks at what Rastro already recorded or has on disk. */
export const READS_LOCAL: Annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
/** Looks at the live page. */
export const READS_PAGE: Annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
/** Can change something on a site that nobody can undo. */
export const ACTS: Annotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

/** Defaults and limits zod spells out that say nothing to whoever calls. */
function slim(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(slim);
  if (node === null || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === '$schema' || key === 'propertyNames') continue;
    if (key === 'maximum' && value === Number.MAX_SAFE_INTEGER) continue;
    if (key === 'exclusiveMinimum' && value === 0) continue;
    out[key] = slim(value);
  }
  return out;
}

export function strictInput(shape: Shape): StandardSchemaWithJSON<Record<string, unknown>, Record<string, unknown>> {
  const schema = z.strictObject(shape);
  const names = Object.keys(shape);
  const json = (): Record<string, unknown> => slim(z.toJSONSchema(schema, { io: 'input' })) as Record<string, unknown>;
  return {
    '~standard': {
      version: 1,
      vendor: 'rastro',
      jsonSchema: { input: json, output: json },
      validate: (value) => {
        const result = schema.safeParse(value ?? {});
        if (result.success) return { value: result.data };
        const takes = names.length > 0 ? ` (it takes: ${names.join(', ')})` : ' (it takes no arguments)';
        return { issues: [{ message: `${describeIssues(result.error, value, names)}${takes}` }] };
      },
    },
  };
}
