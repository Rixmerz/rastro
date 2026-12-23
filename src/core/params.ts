// Turns a failed zod validation into one sentence a caller can act on: which
// argument, what it takes, and what it got. zod's own message is a JSON dump
// of its issues, which an agent pays for and learns little from.

import { z } from 'zod';
import { RastroError } from './types.ts';
import { closest } from './suggest.ts';

function valueAt(input: unknown, path: readonly PropertyKey[]): unknown {
  let node = input;
  for (const key of path) {
    if (node === null || typeof node !== 'object') return undefined;
    node = (node as Record<PropertyKey, unknown>)[key];
  }
  return node;
}

function shown(value: unknown): string {
  const text = typeof value === 'string' ? `"${value}"` : (JSON.stringify(value) ?? String(value));
  return text.length > 60 ? `${text.slice(0, 59)}…` : text;
}

/** The type and not the value: what was passed for the wrong argument may be a
 * password typed as a number. */
function typeOf(value: unknown): string {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'a list' : typeof value === 'object' ? 'an object' : typeof value === 'boolean' ? String(value) : `a ${typeof value}`;
}

const ARTICLE: Record<string, string> = { array: 'a list', object: 'an object', int: 'a whole number', boolean: 'true or false' };

function describeIssue(issue: z.core.$ZodIssue, input: unknown, known: readonly string[]): string {
  const name = issue.path.map(String).join('.');
  const got = valueAt(input, issue.path);
  switch (issue.code) {
    case 'unrecognized_keys': {
      const key = issue.keys[0] ?? '';
      const near = closest(key, known);
      return `unknown argument "${key}"${near ? `, did you mean "${near}"?` : ''}`;
    }
    case 'invalid_type':
      return got === undefined ? `missing "${name}"` : `"${name}" must be ${ARTICLE[issue.expected] ?? `a ${issue.expected}`}, got ${typeOf(got)}`;
    case 'invalid_value':
      return got === undefined
        ? `missing "${name}": one of ${issue.values.map(String).join(', ')}`
        : `"${name}" must be one of ${issue.values.map(String).join(', ')}, got ${shown(got)}`;
    default:
      return `"${name}": ${issue.message}`;
  }
}

/** One sentence for every problem found, at most three. */
export function describeIssues(error: z.ZodError, input: unknown, known: readonly string[]): string {
  return error.issues.slice(0, 3).map((issue) => describeIssue(issue, input, known)).join('; ');
}

/** The argument names an object schema takes, for the message. */
function namesOf(schema: z.ZodType): string[] {
  return schema instanceof z.ZodObject ? Object.keys(schema.shape) : [];
}

/** Validates RPC params; a failure is a usage error in one line. */
export function parseParams<T>(schema: z.ZodType<T>, params: unknown): T {
  const result = schema.safeParse(params);
  if (result.success) return result.data;
  const known = namesOf(schema);
  throw new RastroError(describeIssues(result.error, params, known), known.length > 0 ? `it takes: ${known.join(', ')}` : undefined, 'usage');
}
