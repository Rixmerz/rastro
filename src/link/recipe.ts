// HTTP recipe: the requests a flow's run caused, as templates plus the rules
// that pull each run-specific value out of an earlier response. Holds no
// captured value that could be a credential — see `assertNoCredentials` in
// compile.ts, which runs before a recipe is ever written.

import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

/** Where an extracted value comes from, in the response of the request that
 * carries the rule (the final hop, after redirects). */
export type ExtractRule =
  | { json: string }
  | { input: string }
  | { regex: string; from: 'body' | 'url' | 'location'; decode?: 'js' | 'html' }
  | { query: string };

export interface RecipePart {
  name: string;
  value?: string;
  /** `{{param}}` naming a local file, read at run time through the upload sandbox. */
  file?: string;
  filename?: string;
  contentType?: string;
}

export interface RecipeRequest {
  id: string;
  method: string;
  /** Origin and path; a `{{var}}` in the path is URL-encoded when filled. */
  url: string;
  /** Kept apart from `url` so filled values are encoded, whatever they hold. */
  query?: { name: string; value: string }[];
  headers?: Record<string, string>;
  form?: { name: string; value: string }[];
  json?: unknown;
  multipart?: RecipePart[];
  raw?: string;
  /** Status class of the first hop as recorded: `2xx`, `3xx`... */
  expect?: string;
  /** Sent by page script, not by a form or a navigation. */
  xhr?: boolean;
  /** Where the recorded run ended up: the path with ids as `*`, then the names of its query (`/notes/*?saved`). */
  lands?: string;
  /** What the recorded answer said about itself (`success: true`, `status: ok`, `code: 0`), and `null` for an error field it did not have. */
  answer?: Record<string, string | number | boolean | null>;
  extract?: Record<string, ExtractRule>;
  /** Follow the next pages of a list response and merge their items. */
  paginate?: Paginate;
}

/**
 * How a GET that answered one page of a list asks for the rest. `items` is
 * the JSON path of the array each page carries; the pages' items are merged
 * into that array of the first response, so extraction rules and captures
 * see every item. Stops at `maxPages`, at an empty page, at a page shorter
 * than the first (numeric steps), or when the cursor or next URL runs out.
 */
export interface Paginate {
  /** Query parameter that selects the page; not used with `next.url`. */
  query?: string;
  next: { json: string } | { step: number } | { url: string };
  items: string;
  maxPages: number;
}

export type GeneratedKind = 'uuid' | 'iso' | 'ms' | 's';

export function generated(kind: GeneratedKind): string {
  const now = Date.now();
  return kind === 'uuid' ? crypto.randomUUID() : kind === 'iso' ? new Date(now).toISOString() : String(kind === 's' ? Math.floor(now / 1000) : now);
}

/** A path with its query names. A new name (`error`, `pending`) is how many sites say no with a redirect. */
export function landing(href: string): string {
  const url = new URL(href);
  const names = [...new Set(url.searchParams.keys())].map(encodeURIComponent).sort().join('&');
  return url.pathname + (names ? `?${names}` : '');
}

export function landsOn(pattern: string, href: string): boolean {
  const glob = pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/?]+');
  return new RegExp(`^${glob}$`).test(landing(href));
}

/** Why a 200 is not a yes: an error field the recording did not have, or a flag that changed. */
export function answerProblem(answer: Record<string, string | number | boolean | null>, body: string): string | undefined {
  let got: unknown;
  try {
    got = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (got === null || typeof got !== 'object' || Array.isArray(got)) return undefined;
  for (const [key, want] of Object.entries(answer)) {
    const v = (got as Record<string, unknown>)[key];
    const empty = v === undefined || v === null || v === false || v === '' || (Array.isArray(v) && v.length === 0);
    if (want === null ? !empty : v !== want) return `${key}: ${(JSON.stringify(v) ?? 'missing').slice(0, 160)}`;
  }
  return undefined;
}

/** What a page wrote as `\/`, `\u002B` or `&#x2B;` inside a script or an attribute. */
export function decodeText(text: string, kind: 'js' | 'html' | undefined): string {
  if (kind === 'js') return text.replace(/\\(?:u([0-9a-f]{4})|x([0-9a-f]{2})|([^ux]))/gi, (_m, u?: string, x?: string, c?: string) => (c === undefined ? String.fromCharCode(parseInt((u ?? x)!, 16)) : ({ n: '\n', r: '\r', t: '\t' })[c] ?? c));
  if (kind !== 'html') return text;
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(?:x([0-9a-f]{1,6})|(\d{1,7}));/gi, (_m, h: string | undefined, d: string | undefined) => String.fromCodePoint(h ? parseInt(h, 16) : Number(d)))
    .replace(/&amp;/g, '&');
}

/** A path segment a URL parser would swallow turns `DELETE /files/x` into `DELETE /`. */
export function pathSegment(value: string): string {
  if (value === '' || value === '.' || value === '..') throw new Error(`${JSON.stringify(value)} cannot be part of a path`);
  return encodeURIComponent(value);
}

/** A flow's `capture` step, applied to the replayed responses. */
export interface RecipeOutput {
  as: string;
  request: string;
  json?: string;
  fields?: Record<string, string>;
}

export interface Recipe {
  flow: string;
  /** sha256 of the flow file this was compiled from: a mismatch means stale. */
  flowHash: string;
  params: string[];
  requests: RecipeRequest[];
  /** Values the page made up in the recording, made up again on every run. */
  generate?: Record<string, GeneratedKind>;
  outputs?: RecipeOutput[];
  warnings?: string[];
}

const ruleSchema = z.union([
  z.strictObject({ json: z.string() }),
  z.strictObject({ input: z.string() }),
  z.strictObject({ regex: z.string(), from: z.enum(['body', 'url', 'location']), decode: z.enum(['js', 'html']).optional() }),
  z.strictObject({ query: z.string() }),
]);

const partSchema = z.strictObject({
  name: z.string(),
  value: z.string().optional(),
  file: z.string().optional(),
  filename: z.string().optional(),
  contentType: z.string().optional(),
});

const paginateSchema = z
  .strictObject({
    query: z.string().optional(),
    next: z.union([
      z.strictObject({ json: z.string().min(1) }),
      z.strictObject({ step: z.number().int().positive() }),
      z.strictObject({ url: z.string().min(1) }),
    ]),
    items: z.string(),
    maxPages: z.number().int().min(1).max(1000),
  })
  .refine((p) => ('url' in p.next ? p.query === undefined : p.query !== undefined), {
    message: 'paginate needs query with next.json or next.step, and no query with next.url',
  });

const requestSchema = z.strictObject({
  id: z.string(),
  method: z.string(),
  url: z.string(),
  query: z.array(z.strictObject({ name: z.string(), value: z.string() })).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  form: z.array(z.strictObject({ name: z.string(), value: z.string() })).optional(),
  json: z.unknown().optional(),
  multipart: z.array(partSchema).optional(),
  raw: z.string().optional(),
  expect: z.string().regex(/^[1-5]xx$/).optional(),
  xhr: z.boolean().optional(),
  lands: z.string().optional(),
  answer: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
  extract: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), ruleSchema).optional(),
  paginate: paginateSchema.optional(),
});

const recipeSchema = z.strictObject({
  flow: z.string(),
  flowHash: z.string().regex(/^[0-9a-f]{64}$/),
  params: z.array(z.string()),
  requests: z.array(requestSchema).min(1),
  generate: z.record(z.string(), z.enum(['uuid', 'iso', 'ms', 's'])).optional(),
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
  for (const req of parsed.data.requests) {
    const bodies = [req.form, req.json, req.multipart, req.raw].filter((b) => b !== undefined);
    if (bodies.length > 1) throw new Error(`recipe request ${req.id}: more than one body`);
    if (req.paginate && isWriteRequest(req)) throw new Error(`recipe request ${req.id}: only a read can paginate`);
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

// `{{name}}`, `{{name|number}}` (a JSON number once filled) and
// `{{cookie:NAME}}` (read from the jar when the request is built, so a
// double-submit token is never frozen into the file).
const VAR = /\{\{\s*(cookie:[^}\s]+|[A-Za-z_][A-Za-z0-9_]*)(\|number)?\s*\}\}/g;

export type Resolve = (name: string) => string | undefined;

function lookup(resolve: Resolve, name: string): string {
  const value = resolve(name);
  if (value === undefined) throw new Error(`no value for {{${name}}}`);
  return value;
}

/** Fills every `{{...}}`; an unknown name is an error, never an empty string.
 * `encode` applies to each inserted value (a URL path needs it). */
export function fill(template: string, resolve: Resolve, encode: (v: string) => string = (v) => v): string {
  return template.replace(VAR, (_m, name: string) => encode(lookup(resolve, name)));
}

/** Like `fill` over a JSON value; a string that is exactly `{{x|number}}`
 * becomes a number again, so a bound numeric field keeps its type. */
export function fillDeep(value: unknown, resolve: Resolve): unknown {
  if (typeof value === 'string') {
    const whole = /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\|number\s*\}\}$/.exec(value);
    if (whole) {
      const text = lookup(resolve, whole[1]!);
      if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text)) throw new Error(`${whole[1]!} must be a number, got ${JSON.stringify(text)}`);
      return Number(text);
    }
    return fill(value, resolve);
  }
  if (Array.isArray(value)) return value.map((v) => fillDeep(v, resolve));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [fill(k, resolve), fillDeep(v, resolve)]));
  }
  return value;
}

/** Anything but GET/HEAD/OPTIONS counts as a write: conservative on purpose. */
export function isWriteRequest(req: { method: string }): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase());
}

/** Hosts a recipe talks to: the only cookies its replay needs. */
export function recipeHosts(recipe: Recipe): string[] {
  const hosts = new Set<string>();
  for (const req of recipe.requests) {
    try {
      hosts.add(new URL(req.url.replace(/\{\{[^}]*\}\}/g, 'x')).hostname);
    } catch {
      // a URL the runner could not use either; nothing to scope by.
    }
  }
  return [...hosts];
}

/** Reads a recipe file's hosts, or none when it cannot be parsed. */
export function recipeFileHosts(file: string): string[] {
  try {
    return recipeHosts(parseRecipe(readFileSync(file, 'utf8')));
  } catch {
    return [];
  }
}
