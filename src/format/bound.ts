// The one limit on what a single answer may cost its reader. A page chooses
// how long a line is (2 000 links are one line of `view`, an inlined image is
// one string of `effects`), so counting lines bounds nothing: characters do.

/** Text up to this long is printed whole. */
export const INLINE_CHARS = 4096;
/** Past it, this much is shown and the rest goes to a file. */
const PREVIEW_CHARS = 2000;
const PREVIEW_LINES = 20;

/** The start of a long text: at most 20 lines and 2 000 characters. */
export function previewOf(text: string): string {
  const lines = text.split('\n', PREVIEW_LINES).join('\n');
  return cutAt(lines, PREVIEW_CHARS);
}

/** Never through the middle of a surrogate pair. */
export function cutAt(text: string, max: number): string {
  if (text.length <= max) return text;
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

/** `--json` answers are read by programs as often as by models: more room, but
 * not 600 000 characters of an image someone inlined. */
export const JSON_CHARS = 40_000;
const JSON_STRING_CHARS = 2000;

/** 0 or less lifts the limit. */
export function jsonLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.RASTRO_JSON_MAX ?? JSON_CHARS);
  if (Number.isNaN(raw)) return JSON_CHARS;
  return raw <= 0 ? Number.POSITIVE_INFINITY : raw;
}

/**
 * `data` within `max` characters of JSON. Long strings are shortened first,
 * which is all an inlined image needs; if that is not enough, nothing is
 * returned and the caller points at the file. `chars` is the full size, set
 * only when something was left out.
 */
export function boundJson(data: unknown, max: number): { data: unknown; chars?: number } {
  const chars = (JSON.stringify(data) ?? '').length;
  if (chars <= max) return { data };
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      return node.length > JSON_STRING_CHARS ? `${cutAt(node, 200)}… [${String(node.length - 200)} more characters]` : node;
    }
    if (Array.isArray(node)) return node.map(walk);
    if (node !== null && typeof node === 'object') {
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v)]));
    }
    return node;
  };
  const shorter = walk(data);
  return { data: JSON.stringify(shorter).length <= max ? shorter : null, chars };
}
