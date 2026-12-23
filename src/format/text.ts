// Helpers shared by every formatter.

import { randomBytes } from 'node:crypto';

const MAX_QUOTED = 80;

// Characters nobody sees and a model reads: controls, format characters
// (zero-width, direction overrides, the tag block) and extra variation selectors.
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const INVISIBLE = /[\p{Cf}\u{e0100}-\u{e01ef}]/gu;
/** The ones ordinary text has: soft hyphen, joiners (emoji, Persian), direction marks, BOM. */
const ORDINARY = /[\u00ad\u200b-\u200f\ufeff]/g;

/** `text` without its invisible characters; says so when they look put there on purpose. */
function stripInvisible(text: string): { text: string; note: string } {
  const found = text.match(INVISIBLE)?.join('') ?? '';
  const odd = [...found.replace(ORDINARY, '')].length;
  return { text: found ? text.replace(INVISIBLE, '') : text, note: odd > 0 ? ` (${plural(odd, 'invisible character')} removed)` : '' };
}

function oneLine(text: string): string {
  return text.replace(CONTROLS, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Wraps text that came from the page in «» so the agent can tell page content
 * (untrusted) from tool output. Control and invisible characters are stripped,
 * whitespace is collapsed, and inner guillemets are replaced so the delimiters
 * stay unambiguous.
 */
export function quote(pageText: string | undefined, max = MAX_QUOTED): string {
  const { text, note } = stripInvisible(pageText ?? '');
  const clean = oneLine(text).replace(/«/g, '‹').replace(/»/g, '›');
  const cut = clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
  return `«${cut}»${note}`;
}

/**
 * Strips control and invisible characters (including newlines) and truncates,
 * without the «» wrapping `quote` adds — for values printed unquoted inline (a
 * URL, a storage/cookie key) where guillemets would look wrong but a
 * page-controlled newline still must not break the line-per-record output format.
 */
export function sanitize(s: string, max = 200): string {
  const clean = oneLine(stripInvisible(s ?? '').text);
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** Text of several lines, without what cannot be seen in it. */
export function visible(text: string): string {
  const { text: clean, note } = stripInvisible(text);
  // eslint-disable-next-line no-control-regex
  return clean.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '') + note;
}

/** Long text from a page, between marks it cannot guess: a page can write
 * anything, `no effects` or a button that is not there included. */
export function fence(pageText: string, mark = randomBytes(3).toString('hex')): string {
  return `--- page text ${mark}\n${visible(pageText)}\n--- end ${mark}`;
}

/** Rough token estimate used for budgets: characters / 4. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function plural(n: number, singular: string, pluralForm = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : pluralForm}`;
}
