// HTTP recipe: the requests a flow's run caused, as templates plus the rules
// that pull each run-specific value out of an earlier response. Read from and
// written to YAML next to the flow; `assertNoCredentials` (credentials.ts)
// looks it over before it is ever written.

import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { isWrite, staticUrl } from './runtime/template.ts';
import type { RecipeRequest, Runnable } from './runtime/types.ts';

export type { ExtractRule, GeneratedKind, Paginate, RecipeOutput, RecipePart, RecipeRequest } from './runtime/types.ts';

export interface Recipe extends Runnable {
  flow: string;
  /** sha256 of the flow file this was compiled from: a mismatch means stale. */
  flowHash: string;
  params: string[];
  /** Writes the run sent that the recipe leaves out, as the flow's author allowed: `POST /poll`. */
  ignored?: string[];
  warnings?: string[];
}

const ruleSchema = z.union([
  z.strictObject({ json: z.string() }),
  z.strictObject({ list: z.string(), where: z.record(z.string(), z.string()), json: z.string() }),
  z.strictObject({ select: z.string(), option: z.string() }),
  z.strictObject({ header: z.string() }),
  z.strictObject({ input: z.string() }),
  z.strictObject({ regex: z.string(), from: z.enum(['body', 'url', 'location']), decode: z.enum(['js', 'html']).optional(), near: z.string().optional() }),
  z.strictObject({ query: z.string() }),
]);

const partSchema = z.strictObject({
  name: z.string(),
  value: z.string().optional(),
  file: z.string().optional(),
  filename: z.string().optional(),
  contentType: z.string().optional(),
});

const fieldSchema = z.strictObject({ name: z.string(), value: z.string() });

const submitSchema = z.strictObject({
  page: z.string(),
  form: z.strictObject({ action: z.string(), id: z.string().optional(), near: z.string().optional() }),
  button: fieldSchema.optional(),
  set: z.array(partSchema).optional(),
  drop: z.array(z.string()).optional(),
});

const paginateSchema = z
  .strictObject({
    query: z.string().optional(),
    next: z.union([
      z.strictObject({ json: z.string().min(1) }),
      z.strictObject({ step: z.number().int().positive() }),
      z.strictObject({ url: z.string().min(1) }),
      z.strictObject({ received: z.literal(true) }),
    ]),
    items: z.string(),
    maxPages: z.number().int().min(1).max(1000),
  })
  .refine((p) => ('url' in p.next ? p.query === undefined : p.query !== undefined), {
    message: 'paginate needs query with next.json, next.step or next.received, and no query with next.url',
  });

const requestSchema = z.strictObject({
  id: z.string(),
  method: z.string(),
  url: z.string(),
  query: z.array(fieldSchema).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  form: z.array(fieldSchema).optional(),
  json: z.unknown().optional(),
  multipart: z.array(partSchema).optional(),
  submit: submitSchema.optional(),
  raw: z.string().optional(),
  escape: z.literal('xml').optional(),
  file: z.string().optional(),
  charset: z.string().optional(),
  waitMs: z.number().int().positive().max(600_000).optional(),
  poll: z.strictObject({ everyMs: z.number().int().min(50), forMs: z.number().int().positive().max(600_000) }).optional(),
  expect: z.string().regex(/^[1-5]xx$/).optional(),
  xhr: z.boolean().optional(),
  lands: z.string().optional(),
  answer: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
  says: z.array(z.string().min(1)).optional(),
  extract: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), ruleSchema).optional(),
  paginate: paginateSchema.optional(),
});

const recipeSchema = z.strictObject({
  flow: z.string(),
  flowHash: z.string().regex(/^[0-9a-f]{64}$/),
  params: z.array(z.string()),
  requests: z.array(requestSchema).min(1),
  hosts: z.array(z.string()).optional(),
  generate: z.record(z.string(), z.enum(['uuid', 'iso', 'ms', 's', 'date'])).optional(),
  outputs: z
    .array(
      z.strictObject({
        as: z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/),
        request: z.string(),
        json: z.string().optional(),
        fields: z.record(z.string(), z.string()).optional(),
      }),
    )
    .optional(),
  ignored: z.array(z.string()).optional(),
  warnings: z.array(z.string()).optional(),
});

export function parseRecipe(text: string): Recipe {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    throw new Error(`invalid YAML: ${(err as Error).message}`, { cause: err });
  }
  const parsed = recipeSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`recipe${issue && issue.path.length > 0 ? `.${issue.path.join('.')}` : ''}: ${issue?.message ?? 'invalid'}`);
  }
  const earlier = new Set<string>();
  for (const req of parsed.data.requests) {
    const bodies = [req.submit, req.form, req.json, req.multipart, req.raw, req.file].filter((b) => b !== undefined);
    if (bodies.length > 1) throw new Error(`recipe request ${req.id}: more than one body`);
    if (req.paginate && isWriteRequest(req)) throw new Error(`recipe request ${req.id}: only a read can paginate`);
    if (req.poll && isWriteRequest(req)) throw new Error(`recipe request ${req.id}: only a read can be asked again`);
    if (req.submit && !earlier.has(req.submit.page)) throw new Error(`recipe request ${req.id}: no earlier request ${req.submit.page}`);
    earlier.add(req.id);
  }
  return parsed.data as Recipe;
}

export function stringifyRecipe(recipe: Recipe): string {
  return stringifyYaml(recipe, { lineWidth: 0 });
}

/** The recipe file that belongs to a flow file: `x.yaml` → `x.link.yaml`. */
export function recipePathFor(flowFile: string): string {
  return flowFile.replace(/\.ya?ml$/i, '') + '.link.yaml';
}

export function isWriteRequest(req: { method: string }): boolean {
  return isWrite(req.method);
}

/** Host of a request as recorded, or undefined when the site hands out the address. */
export function requestHost(req: RecipeRequest): string | undefined {
  return staticUrl(req.url)?.hostname;
}

/** Hosts a recipe talks to: the only cookies its replay needs. */
export function recipeHosts(recipe: Recipe): string[] {
  return [...new Set([...recipe.requests.flatMap((r) => requestHost(r) ?? []), ...(recipe.hosts ?? [])])];
}

/** Reads a recipe file's hosts, or none when it cannot be parsed. */
export function recipeFileHosts(file: string): string[] {
  try {
    return recipeHosts(parseRecipe(readFileSync(file, 'utf8')));
  } catch {
    return [];
  }
}
