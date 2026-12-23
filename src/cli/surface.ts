// Arguments of the commands that touch the page. What is left over or missing
// is an error: `fill e12 Ana María` used to type «Ana» and say nothing.

import { parseArgs } from 'node:util';
import type { ParseArgsConfig } from 'node:util';
import { STEP_METHODS, type ActKind } from '../core/act-kinds.ts';
import { readPiped } from './prompt.ts';
import { resolvePath, splitList, toNumber, USAGE, UsageError, type Dispatch } from './args.ts';

type Values = Record<string, string | boolean | (string | boolean)[] | undefined>;

const NEGATIVE = /^-\.?\d/;

export function sub(argv: string[], options: ParseArgsConfig['options']): { values: Values; positionals: string[] } {
  try {
    // `-5` and `-12.05,-77.04` are values, never options: the mark keeps
    // `parseArgs` from taking them for one.
    const result = parseArgs({ args: argv.map((a) => (NEGATIVE.test(a) ? `\0${a}` : a)), options, allowPositionals: true, strict: true });
    const clean = <T>(v: T): T => (typeof v === 'string' ? (v.replace(/^\0/, '') as T) : v);
    const values: Values = {};
    for (const [k, v] of Object.entries(result.values as Values)) values[k] = Array.isArray(v) ? v.map(clean) : clean(v);
    return { values, positionals: result.positionals.map(clean) };
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
}

export function str(v: Values[string]): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

export function bool(v: Values[string]): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined;
}

export function list(v: Values[string]): string[] {
  if (v === undefined) return [];
  const arr = Array.isArray(v) ? v : [v];
  return arr.filter((x): x is string => typeof x === 'string');
}

const fail = (message: string, command: string): never => {
  throw new UsageError(`${message}\nusage: ${USAGE[command] ?? ''}`);
};

/** `what` says in words what the command takes: `one value`. */
export function atMost(positionals: string[], max: number, command: string, what?: string): void {
  if (positionals.length <= max) return;
  if (what === undefined) fail(`${command} takes no positional argument (got "${positionals[0]!}")`, command);
  fail(`${command} takes ${what!} (got ${String(positionals.length)}): quote it if it has spaces`, command);
}

export const isRef = (s: string): boolean => /^(?:(?:f\d+)?e|x)\d+$/.test(s);
const FIELD = /^((?:(?:f\d+)?e|x)\d+)=([\s\S]*)$/;

const TARGET = { text: { type: 'string' } } as const;
const DIALOG = { dialog: { type: 'string' }, 'dialog-text': { type: 'string' } } as const;
const MOUSE = { button: { type: 'string' }, modifiers: { type: 'string' } } as const;

const SECRET = { secret: { type: 'boolean' }, from: { type: 'string' }, stdin: { type: 'boolean' } } as const;

/** What to type: the argument, or a secret that never was one. */
function typedOf(command: 'fill' | 'type', values: Values, rest: string[], missing: string): Record<string, unknown> {
  const from = str(values.from);
  const stdin = bool(values.stdin) === true;
  if (from === undefined && !stdin) {
    if (rest.length === 0) fail(missing, command);
    if (rest.length > 1) fail(`${command} takes one ${command === 'fill' ? 'value' : 'text'} (got ${String(rest.length)}): quote it`, command);
    if (values.secret === true) warnTyped(rest);
    return { value: rest[0], secret: bool(values.secret) };
  }
  if (from !== undefined && stdin) fail(`${command} takes --from or --stdin, not both`, command);
  if (rest.length > 0) fail(`${command} takes a value, --from or --stdin: only one of them`, command);
  return from !== undefined ? { from } : { value: readPiped(), secret: true };
}

const warnTyped = (typed: string[]): void => {
  if (typed.every((value) => value.startsWith('secret:'))) return;
  console.error('warning: a value on the command line stays in the shell history, and other programs can read it: use --stdin, or --from secret:<name>');
};

const dialogOf = (values: Values): Record<string, unknown> => ({ dialog: str(values.dialog), dialogText: str(values['dialog-text']) });

/** The ref, unless `--text` names the target; and what is left. */
function targetOf(command: string, values: Values, positionals: string[]): { target: { ref?: string; text?: string }; rest: string[] } {
  const text = str(values.text);
  if (text !== undefined) {
    if (positionals[0] !== undefined && isRef(positionals[0])) fail(`${command} takes a ref or --text, not both`, command);
    return { target: { text }, rest: positionals };
  }
  const [ref, ...rest] = positionals;
  if (ref === undefined) fail(`missing ref`, command);
  return { target: { ref: ref! }, rest };
}

type SimpleKind = Exclude<ActKind, 'fill' | 'press' | 'scroll' | 'drag'>;

export function dispatchAct(kind: SimpleKind, argv: string[]): Dispatch {
  const mouse = kind === 'click' || kind === 'dblclick';
  const { values, positionals } = sub(argv, { ...TARGET, ...DIALOG, ...(mouse ? MOUSE : {}), ...(kind === 'type' ? SECRET : {}) });
  const { target, rest } = targetOf(kind, values, positionals);
  const params: Record<string, unknown> = { ...target, kind, ...dialogOf(values) };
  if (mouse) {
    params.button = str(values.button);
    params.modifiers = splitList(str(values.modifiers));
  }
  switch (kind) {
    case 'type':
      return { method: 'act', params: { ...params, ...typedOf('type', values, rest, 'type needs a text') } };
    case 'select':
    case 'upload': {
      if (rest.length === 0) fail(`missing ${kind === 'select' ? 'option' : 'file'}`, kind);
      const given = kind === 'upload' ? rest.map(resolvePath) : rest;
      return { method: 'act', params: { ...params, ...(given.length === 1 ? { value: given[0] } : { values: given }) } };
    }
    default:
      if (rest.length > 0) fail(`${kind} takes one ref (got "${rest[0]!}" too)`, kind);
      return { method: 'act', params };
  }
}

export function dispatchFill(argv: string[]): Dispatch {
  const { values, positionals } = sub(argv, { ...TARGET, ...DIALOG, ...SECRET, submit: { type: 'string' }, press: { type: 'string' } });
  const secret = bool(values.secret);
  const sends = values.submit !== undefined || values.press !== undefined;
  if (values.submit !== undefined && values.press !== undefined) fail('fill takes --submit or --press, not both', 'fill');
  const form = (fields: Record<string, unknown>[]): Dispatch => ({
    method: 'fillForm',
    params: {
      fields,
      submit: str(values.submit),
      press: str(values.press),
      // A file field takes a path, and only this process knows from where.
      cwd: process.cwd(),
      ...dialogOf(values),
    },
  });
  if (positionals[0] !== undefined && FIELD.test(positionals[0])) {
    if (values.from !== undefined || values.stdin === true) fail('--from and --stdin fill one field: rastro fill <ref> --from secret:<name>', 'fill');
    if (secret) warnTyped(positionals.map((p) => p.slice(p.indexOf('=') + 1)));
    const fields = new Map<string, string[]>();
    for (const p of positionals) {
      const [, ref, value] = FIELD.exec(p) ?? fail(`expected ref=value, got "${p}": quote values with spaces, e6="San José"`, 'fill');
      // Given twice it is a list: several options, several files.
      fields.set(ref!, [...(fields.get(ref!) ?? []), value!]);
    }
    return form([...fields].map(([ref, v]) => ({ ref, ...(v.length === 1 ? { value: v[0] } : { values: v }), ...(secret ? { secret } : {}) })));
  }
  const { target, rest } = targetOf('fill', values, positionals);
  if (sends && target.ref === undefined) fail('--submit and --press need a ref', 'fill');
  const typed = typedOf('fill', values, rest, `fill needs a value; to empty the field: rastro clear ${target.ref ?? '--text ...'}`);
  if (sends) return form([{ ref: target.ref, ...typed }]);
  return { method: 'act', params: { ...target, kind: 'fill', ...typed, ...dialogOf(values) } };
}

export function dispatchPress(argv: string[]): Dispatch {
  const { values, positionals } = sub(argv, { ...TARGET, ...DIALOG });
  if (positionals.length > 2) fail(`press takes a ref and a key (got ${String(positionals.length)})`, 'press');
  const text = str(values.text);
  const [ref, key] = positionals.length === 2 ? positionals : [undefined, positionals[0]];
  if (key === undefined || (positionals.length === 1 && (isRef(key) || key === '-'))) fail('missing key', 'press');
  return { method: 'act', params: { ...(text !== undefined ? { text } : ref === undefined || ref === '-' ? {} : { ref }), kind: 'press', value: key, ...dialogOf(values) } };
}

export function dispatchScroll(argv: string[]): Dispatch {
  const { values, positionals } = sub(argv, { ...TARGET, until: { type: 'string' } });
  const [first] = positionals;
  const ref = first !== undefined && isRef(first) ? first : undefined;
  const rest = first === '-' || ref !== undefined ? positionals.slice(1) : positionals;
  if (rest.length > 1) fail(`scroll takes one direction (got ${String(rest.length)})`, 'scroll');
  const text = str(values.text);
  const until = str(values.until);
  if (positionals.length === 0 && text === undefined && until === undefined) fail('scroll needs a ref or a direction', 'scroll');
  return { method: 'act', params: { ref, text, kind: 'scroll', value: rest[0], until } };
}

export function dispatchDrag(argv: string[]): Dispatch {
  const { values, positionals } = sub(argv, DIALOG);
  if (positionals.length !== 2) fail(`drag takes two arguments, what and where (got ${String(positionals.length)})`, 'drag');
  return { method: 'act', params: { ref: positionals[0], kind: 'drag', to: positionals[1], ...dialogOf(values) } };
}

export function dispatchWait(argv: string[]): Dispatch {
  const { values, positionals } = sub(argv, {
    ...TARGET,
    gone: { type: 'string' },
    url: { type: 'string' },
    ref: { type: 'string' },
    download: { type: 'boolean' },
    ms: { type: 'string' },
    'timeout-ms': { type: 'string' },
  });
  atMost(positionals, 1, 'wait', 'one text');
  const [what] = positionals;
  const ref = str(values.ref) ?? (what !== undefined && isRef(what) ? what : undefined);
  const targets = {
    text: str(values.text) ?? (ref === undefined ? what : undefined),
    gone: str(values.gone),
    url: str(values.url),
    ref,
    download: bool(values.download),
    ms: toNumber(str(values.ms), '--ms'),
  };
  const given = Object.values(targets).filter((v) => v !== undefined).length;
  if (given !== 1) fail(`wait takes one thing to wait for (got ${String(given)})`, 'wait');
  return { method: 'wait', params: { ...targets, timeoutMs: toNumber(str(values['timeout-ms']), '--timeout-ms') } };
}

export function dispatchDialog(argv: string[]): Dispatch {
  const [answer, ...rest] = sub(argv, {}).positionals;
  if (answer !== undefined && answer !== 'accept' && answer !== 'dismiss') fail(`dialog takes accept or dismiss (got "${answer}")`, 'dialog');
  if (rest.length > 1) fail(`dialog accept takes one text (got ${String(rest.length)}): quote it`, 'dialog');
  if (answer === 'dismiss' && rest.length > 0) fail('dialog dismiss takes no text', 'dialog');
  return { method: 'dialog', params: { answer, text: rest[0] } };
}

export function dispatchTabs(argv: string[]): Dispatch {
  const { values, positionals } = sub(argv, { select: { type: 'string' }, close: { type: 'string' } });
  const [verb, tab, ...extra] = positionals;
  if (verb !== undefined) {
    // `tabs use t2` used to list the tabs and ignore the rest without a word,
    // so the tab never changed and nothing said why.
    if ((verb !== 'select' && verb !== 'close') || extra.length > 0) fail(`tabs takes select or close and one tab (got "${positionals.join(' ')}")`, 'tabs');
    if (tab === undefined) fail(`missing tab`, 'tabs');
    return { method: 'tabs', params: { [verb]: tab } };
  }
  return { method: 'tabs', params: { select: str(values.select), close: str(values.close) } };
}

/** Splits a step the way a shell would: spaces, and quotes to keep them. */
export function splitWords(line: string): string[] {
  const words: string[] = [];
  let word: string | undefined;
  let quoteChar = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quoteChar !== '') {
      if (c === quoteChar) quoteChar = '';
      else if (c === '\\' && quoteChar === '"' && i + 1 < line.length) word += line[++i]!;
      else word += c;
    } else if (c === '"' || c === "'") {
      quoteChar = c;
      word ??= '';
    } else if (/\s/.test(c)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else {
      word = (word ?? '') + c;
    }
  }
  if (quoteChar !== '') throw new UsageError(`unclosed ${quoteChar} in step: ${line}`);
  if (word !== undefined) words.push(word);
  return words;
}

export function dispatchSteps(argv: string[], dispatch: (command: string, argv: string[]) => Dispatch): Dispatch {
  const { values, positionals } = sub(argv, { 'keep-going': { type: 'boolean' } });
  if (positionals.length === 0) fail('steps needs at least one step', 'steps');
  const steps = positionals.map((line, i) => {
    const [command, ...rest] = splitWords(line);
    if (command === undefined) return fail(`step ${String(i + 1)} is empty`, 'steps');
    let d: Dispatch;
    try {
      d = dispatch(command, rest);
    } catch (err) {
      if (err instanceof UsageError) throw new UsageError(`step ${String(i + 1)} (${line}): ${err.message.split('\n')[0]!}`);
      throw err;
    }
    if (!(STEP_METHODS as readonly string[]).includes(d.method)) fail(`step ${String(i + 1)}: ${command} cannot be a step`, 'steps');
    return { do: d.method, ...d.params };
  });
  return { method: 'steps', params: { steps, keepGoing: bool(values['keep-going']) } };
}
