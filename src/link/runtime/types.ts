// The recipe as data. Shared by the compiler, Rastro's own HTTP engine and the
// clients `flow emit` writes, so nothing here may import anything.
//
// Every string of a request may hold templates (see template.ts): `{{name}}`
// is a parameter or an extracted value, `{{cookie:NAME}}` a cookie of the
// session, and `{{name|filter}}` a value written the way the site writes it.

/** Where a run-specific value comes from, in the response of the request that
 * carries the rule (the final hop, after redirects). */
export type ExtractRule =
  | { json: string }
  /** `json` inside the only row of `list` whose fields equal `where`; with no
   * conditions the list must have exactly one row. Never "the third row". */
  | { list: string; where: Record<string, string>; json: string }
  | { input: string }
  /** The value of the option that reads `option`, in the `<select>` with this name. */
  | { select: string; option: string }
  /** Its first group; with `near`, only inside the one table row or list item that says that. */
  | { regex: string; from: 'body' | 'url' | 'location'; decode?: 'js' | 'html'; near?: string }
  | { query: string }
  | { header: string };

export interface Field {
  name: string;
  value: string;
}

export interface RecipePart {
  name: string;
  value?: string;
  /** `{{param}}` naming a local file, read at run time through the upload sandbox. */
  file?: string;
  filename?: string;
  contentType?: string;
}

/** Which form of a page a submission uses. */
export interface FormRef {
  /** Path of the form's action when it was recorded, ids as `*`. */
  action: string;
  id?: string;
  /** Text of the table row or list item the form sits in, when several forms are alike. */
  near?: string;
}

/**
 * A submission described the way the web describes it: this form, these
 * fields, this button. Whatever the flow did not touch (tokens, hidden
 * fields, defaults) is read from the page of the current run.
 */
export interface Submission {
  /** Id of the earlier request whose page holds the form. */
  page: string;
  form: FormRef;
  /** The button that was pressed, when it sends a value of its own. */
  button?: Field;
  /** Fields the flow filled in, or that a script of the page added or changed. */
  set?: RecipePart[];
  /** Fields the page removed before sending. */
  drop?: string[];
}

/**
 * How a GET that answered one page of a list asks for the rest. `items` is
 * the JSON path of the array each page carries; the pages' items are merged
 * into that array of the first response, so rules and captures see them all.
 */
export interface Paginate {
  /** Query parameter that selects the page; not used with `next.url`. */
  query?: string;
  /** `received` moves an offset by the items that came, whatever was asked for. */
  next: { json: string } | { step: number } | { url: string } | { received: true };
  items: string;
  maxPages: number;
}

export type GeneratedKind = 'uuid' | 'iso' | 'ms' | 's' | 'date';

export type Answer = Record<string, string | number | boolean | null>;

export interface RecipeRequest {
  id: string;
  method: string;
  /** Origin and path; a value filled into the path is encoded. A URL that is
   * one whole template is used as the site handed it out. */
  url: string;
  /** Kept apart from `url` so filled values are encoded, whatever they hold. */
  query?: Field[];
  headers?: Record<string, string>;
  /** Fields come from a page's form; `form`/`multipart`/`query` are not used. */
  submit?: Submission;
  form?: Field[];
  json?: unknown;
  multipart?: RecipePart[];
  raw?: string;
  /** How a value goes into `raw`. */
  escape?: 'xml';
  /** `{{param}}` naming a local file that is the whole body. */
  file?: string;
  /** Encoding of the page the form was on, when it is not UTF-8. */
  charset?: string;
  /** Milliseconds the flow's author waits before this request. */
  waitMs?: number;
  /** Ask again until the extraction rules find their values: a job in a queue. */
  poll?: { everyMs: number; forMs: number };
  /** Status class of the first hop as recorded: `2xx`, `3xx`... */
  expect?: string;
  /** Sent by page script, not by a form or a navigation. */
  xhr?: boolean;
  /** Where the recorded run ended up: the path with ids as `*`, then the names of its query (`/notes/*?saved`). */
  lands?: string;
  /** What the recorded answer said about itself (`success: true`, `code: 0`), and `null` for an error field it did not have. */
  answer?: Answer;
  /** Text the flow asserts, which the recorded response held. */
  says?: string[];
  extract?: Record<string, ExtractRule>;
  /** Follow the next pages of a list response and merge their items. */
  paginate?: Paginate;
}

/** A flow's `capture` step, applied to the replayed responses. */
export interface RecipeOutput {
  as: string;
  request: string;
  json?: string;
  fields?: Record<string, string>;
}

/** The part of a recipe an engine needs to run it. */
export interface Runnable {
  requests: RecipeRequest[];
  /** Hosts of URLs the site hands out during the run (a signed upload address). */
  hosts?: string[];
  /** Values the page made up in the recording, made up again on every run. */
  generate?: Record<string, GeneratedKind>;
  outputs?: RecipeOutput[];
}
