// Turns a Flow into a @playwright/test spec file. Pure string generation:
// no filesystem access, no Playwright import.

import type { CaptureSpec, Condition, Expect, Flow, FlowParam, FlowStep, ReadSpec, Target } from './format.ts';
import { parseRequestPattern, stepKind, visitStepTexts, type StepKind } from './format.ts';
import { frameAddress } from '../perception/describe-element.ts';

// The suffix appended to a URL-assertion path so a path match doesn't also
// match a longer path that merely starts with it.
const URL_SUFFIX_LITERAL = "'(\\\\?|$|#)'";
const URL_PREFIX = '^[^/]+//[^/]+';

/** Roles `getByRole` knows. The recorder falls back to the tag name, and `getByRole("span")` never matches. */
const ARIA_ROLES = new Set('alert alertdialog article banner blockquote button caption cell checkbox columnheader combobox complementary contentinfo definition dialog document feed figure form generic grid gridcell group heading img link list listbox listitem log main marquee math menu menubar menuitem menuitemcheckbox menuitemradio meter navigation none note option paragraph progressbar radio radiogroup region row rowgroup rowheader scrollbar search searchbox separator slider spinbutton status switch tab table tablist tabpanel term textbox time timer toolbar tooltip tree treegrid treeitem'.split(' '));
const RESERVED = new Set('break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package private protected public await async arguments eval undefined test expect page process'.split(' '));
const ident = (name: string): string => (RESERVED.has(name) || /^[0-9]/.test(name) ? `p_${name}` : name);

/** Set by nearly every shell or CI: a param of that name read from them would get somebody else's value. */
const TAKEN_ENV = new Set(['PATH', 'HOME', 'USER', 'LANG', 'SHELL', 'TERM', 'PWD', 'TMPDIR', 'LOGNAME', 'HOSTNAME', 'MAIL', 'EDITOR', 'TZ', 'CI', 'HOST']);

const PLACEHOLDER = /\{\{\s*([a-zA-Z0-9_$]+)\s*\}\}/g;

/** A flow text as an expression: its params are the constants of the spec. */
function valueExprFor(value: string): string {
  const soleParam = /^\{\{\s*([a-zA-Z0-9_$]+)\s*\}\}$/.exec(value);
  if (soleParam) return ident(soleParam[1]!);
  if (value.search(PLACEHOLDER) === -1) return JSON.stringify(value);
  const text = (raw: string): string => raw.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${').replace(/\r/g, '\\r');
  let out = '';
  let at = 0;
  for (const m of value.matchAll(PLACEHOLDER)) {
    out += `${text(value.slice(at, m.index))}\${${ident(m[1]!)}}`;
    at = m.index + m[0].length;
  }
  return `\`${out}${text(value.slice(at))}\``;
}

// ---------------------------------------------------------------------------
// Helpers written into the spec, each only when a step uses it.
// ---------------------------------------------------------------------------

const HELPERS = {
  glob: `/** A path as the source of a regular expression, with * for anything. */
function glob(path: string, any: string): string {
  return path.replace(/[.+?^\${}()|[\\]\\\\]/g, '\\\\$&').replace(/\\*/g, any);
}`,
  frameAt: `/** The frame at an address, whatever its query says today. */
async function frameAt(page: Page, address: string): Promise<Frame> {
  const at = (f: Frame): boolean => f !== page.mainFrame() && (/^https?:/.test(f.url()) ? new URL(f.url()).origin + new URL(f.url()).pathname : f.url()) === address;
  await expect.poll(() => page.frames().some(at)).toBe(true);
  return page.frames().find(at)!;
}`,
  onRow: `/** Of several elements alike, the one on the line that reads \`row\`. */
async function onRow(found: Locator, row: string): Promise<Locator> {
  for (const end = Date.now() + 5000; ; await new Promise((r) => setTimeout(r, 100))) {
    for (const one of await found.all()) {
      const here = await one.evaluate((el, text) => {
        for (let n: Element | null = el; n; n = n.parentElement) if (((n as HTMLElement).innerText ?? '').replace(/\\s+/g, ' ').trim().slice(0, 120) === text) return true;
        return false;
      }, row);
      if (here) return one;
    }
    if (Date.now() > end) throw new Error(\`nothing on the row \${row}\`);
  }
}`,
  choose: `/** An option goes by its text, and by its value when no text matches. */
async function choose(select: Locator, option: string): Promise<void> {
  const texts = await select.evaluate((el) => Array.from((el as HTMLSelectElement).options, (o) => o.text.trim()));
  await select.selectOption(texts.includes(option.trim()) ? { label: option.trim() } : option);
}`,
  tick: `/** A styled checkbox hides the real one: then its label is what gets pressed. */
async function tick(box: Locator, on: boolean): Promise<void> {
  await box.waitFor({ state: 'attached' });
  if (await box.isVisible()) return box.setChecked(on);
  if ((await box.isChecked()) !== on) await box.evaluate((el) => ((el as HTMLInputElement).labels?.[0] ?? (el as HTMLElement)).click());
}`,
  pick: `/** Follows a path like items[0].name or items[*].id through a JSON document. */
function pick(node: unknown, path: string): unknown {
  let rest = path.match(/[^.[\\]]+|\\[\\d+\\]|\\[\\*\\]/g) ?? [];
  while (rest.length > 0) {
    const [head, ...tail] = rest;
    if (typeof node === 'string') node = JSON.parse(node);
    if (head === '[*]') return (node as unknown[]).map((el) => pick(el, tail.join('.'))).filter((v) => v !== undefined);
    if (node === null || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[head!.replace(/^\\[|\\]$/g, '')];
    rest = tail;
  }
  return node;
}`,
};
type Helper = keyof typeof HELPERS;

/** What the steps emitted so far need from the top of the file. */
class Emitter {
  readonly helpers = new Set<Helper>();
  private responses = 0;
  /** Some step looks back at the responses: each action marks where its own begin. */
  readonly keepsResponses: boolean;

  constructor(keepsResponses: boolean) {
    this.keepsResponses = keepsResponses;
  }

  use(helper: Helper): Helper {
    this.helpers.add(helper);
    return helper;
  }

  nextResponse(): string {
    return `resp${++this.responses}`;
  }
}

function baseLocator(target: Target): string {
  const role = target.role !== undefined && ARIA_ROLES.has(target.role) ? target.role : undefined;
  if (role && target.name) {
    return `page.getByRole(${JSON.stringify(role)}, { name: ${valueExprFor(target.name)}, exact: true })`;
  }
  const { label, testId, placeholder, text, css, id } = target;
  // The label around a dropdown holds the text of every option too, so no exact match there.
  if (label && target.tag === 'select') return `page.locator('select').and(page.getByLabel(${valueExprFor(label)}))`;
  if (label) return `page.getByLabel(${valueExprFor(label)}, { exact: true })`;
  if (testId) return `page.getByTestId(${valueExprFor(testId)})`;
  if (placeholder) return `page.getByPlaceholder(${valueExprFor(placeholder)}, { exact: true })`;
  if (text) return `page.getByText(${valueExprFor(text)}, { exact: true })`;
  if (css) return `page.locator(${valueExprFor(css)})`;
  if (id) return `page.locator(${valueExprFor(`[id=${JSON.stringify(id)}]`)})`;
  // A role on its own describes nothing, so it comes last.
  if (role) return `page.getByRole(${JSON.stringify(role)})`;
  if (target.name) return `page.getByText(${valueExprFor(target.name)}, { exact: true })`;
  throw new Error('target has no locator field');
}

export function bundleToLocator(target: Target, out: Emitter = new Emitter(false)): string {
  let locator = baseLocator(target);
  if (target.frame) {
    const frame = `(await ${out.use('frameAt')}(page, ${JSON.stringify(frameAddress(target.frame))}))`;
    locator = `${frame}${locator.slice('page'.length)}`.replace('.and(page.', () => `.and(${frame}.`);
  }
  if (target.row !== undefined) locator = `(await ${out.use('onRow')}(${locator}, ${valueExprFor(target.row)}))`;
  return locator;
}

// S8 (CWE-94): text that ends up in a `//` comment must not be able to close
// it with a newline and let the rest of the line run as code.
function commentSafe(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]+/g, ' ');
}

/** `new RegExp(…)` for an address whose path is `path`. */
function urlRegExp(path: string, out: Emitter): string {
  if (path.search(PLACEHOLDER) === -1) return `new RegExp(${JSON.stringify(URL_PREFIX + regexSourceForGlob(path, '[^?#]*'))} + ${URL_SUFFIX_LITERAL})`;
  return `new RegExp(${JSON.stringify(URL_PREFIX)} + ${out.use('glob')}(${valueExprFor(path)}, '[^?#]*') + ${URL_SUFFIX_LITERAL})`;
}

function toHaveUrlLine(indent: string, path: string, out: Emitter): string {
  return `${indent}await expect(page).toHaveURL(${urlRegExp(path, out)});`;
}

// A small local mirror of format.ts's glob translation: that one produces a
// boolean match, this one has to produce the *source text* of a RegExp
// constructor call embedded in generated code, so it isn't the same function.
function regexSourceForGlob(glob: string, any = '.*'): string {
  return glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, any);
}

/** `r` is the response in the expression this returns. */
function responseTest(pattern: string, out: Emitter): string {
  const { method, path, status } = parseRequestPattern(pattern);
  // Many APIs name the operation in the query: a pattern with one is compared with it.
  const seen = path.includes('?') ? '(new URL(r.url()).pathname + new URL(r.url()).search)' : 'new URL(r.url()).pathname';
  const pathExpr = !path.includes('*')
    ? `${seen} === ${valueExprFor(path)}`
    : path.search(PLACEHOLDER) === -1
      ? `new RegExp(${JSON.stringify(`^${regexSourceForGlob(path)}$`)}).test(${seen})`
      : `new RegExp('^' + ${out.use('glob')}(${valueExprFor(path)}, '.*') + '$').test(${seen})`;
  const statusExpr =
    status.exact !== undefined
      ? `r.status() === ${status.exact}`
      : `r.status() >= ${(status.klass ?? 0) * 100} && r.status() < ${((status.klass ?? 0) + 1) * 100}`;
  return `r.request().method() === ${JSON.stringify(method)} && ${pathExpr} && ${statusExpr}`;
}

function emitActionLines(indent: string, actionExpr: string, expect: Expect | undefined, out: Emitter): string[] {
  const lines: string[] = [];
  const requests = expect?.requests ?? [];

  if (out.keepsResponses) lines.push(`${indent}mark = responses.length;`);
  if (requests.length > 0) {
    lines.push(`${indent}const [${requests.map(() => out.nextResponse()).join(', ')}] = await Promise.all([`);
    for (const pattern of requests) lines.push(`${indent}  page.waitForResponse((r) => ${responseTest(pattern, out)}),`);
    lines.push(`${indent}  ${actionExpr},`);
    lines.push(`${indent}]);`);
  } else {
    lines.push(`${indent}await ${actionExpr};`);
  }

  if (expect?.url !== undefined) lines.push(toHaveUrlLine(indent, expect.url, out));
  return lines;
}

/** A page often keeps a hidden copy of a text (a closed menu, a template): only what can be seen counts. */
const visibleText = (text: string): string => `page.getByText(${valueExprFor(text)}).filter({ visible: true }).first()`;

function emitWait(indent: string, wait: { text?: string; url?: string; ms?: number }, out: Emitter): string[] {
  const lines: string[] = [];
  if (wait.text !== undefined) lines.push(`${indent}await expect(${visibleText(wait.text)}).toBeVisible();`);
  if (wait.url !== undefined) lines.push(`${indent}await page.waitForURL(${urlRegExp(wait.url, out)});`);
  if (wait.ms !== undefined) lines.push(`${indent}await page.waitForTimeout(${wait.ms});`);
  return lines;
}

/** Whether a response since the last action fits; undefined for a pattern that is none. */
function sinceLastAction(pattern: string, out: Emitter): string | undefined {
  try {
    return `responses.slice(mark).some((r) => ${responseTest(pattern, out)})`;
  } catch {
    return undefined;
  }
}

function emitAssert(indent: string, condition: Condition, out: Emitter): string[] {
  const lines: string[] = [];
  if (condition.text !== undefined) lines.push(`${indent}await expect(${visibleText(condition.text)}).toBeVisible();`);
  if (condition.url !== undefined) lines.push(toHaveUrlLine(indent, condition.url, out));
  if (condition.request !== undefined) {
    const seen = sinceLastAction(condition.request, out);
    lines.push(seen === undefined
      ? `${indent}// ${commentSafe(`assert request ${condition.request}`)} (not exported: not a request pattern)`
      : `${indent}await expect.poll(() => ${seen}).toBe(true);`);
  }
  return lines;
}

function emitIf(indent: string, step: { if: Condition; then: FlowStep[]; else?: FlowStep[] }, out: Emitter): string[] {
  const { text, url, request } = step.if;
  const all: string[] = [];
  if (text !== undefined) all.push(`(await ${visibleText(text)}.waitFor({ timeout: 1000 }).then(() => true, () => false))`);
  if (url !== undefined) all.push(`${urlRegExp(url, out)}.test(page.url())`);
  if (request !== undefined) {
    const seen = sinceLastAction(request, out);
    if (seen === undefined) return [`${indent}// ${commentSafe(`if request ${request}`)} (not exported: not a request pattern)`];
    all.push(seen);
  }

  const lines: string[] = [`${indent}if (${all.join(' && ')}) {`, ...emitSteps(step.then, `${indent}  `, out)];
  if (step.else && step.else.length > 0) {
    lines.push(`${indent}} else {`, ...emitSteps(step.else, `${indent}  `, out));
  }
  lines.push(`${indent}}`);
  return lines;
}

function emitCapture(indent: string, name: string, spec: CaptureSpec, out: Emitter): string[] {
  const test = responseTest(spec.request, out);
  const json = `await responses.findLast((r) => ${test})!.json()`;
  const whole = spec.json === undefined ? json : `${out.use('pick')}(${json}, ${JSON.stringify(spec.json)})`;
  const lines = [`${indent}await expect.poll(() => responses.some((r) => ${test})).toBe(true);`];
  if (!spec.fields) return [...lines, `${indent}const ${name} = ${whole};`];
  out.use('pick');
  const fields = Object.entries(spec.fields).map(([key, path]) => `${JSON.stringify(key)}: pick(el, ${JSON.stringify(path)}) ?? null`);
  return [...lines, `${indent}const ${name} = [${whole}].flat().map((el) => ({ ${fields.join(', ')} }));`];
}

function emitStep(step: FlowStep, indent: string, out: Emitter): string[] {
  const kind = stepKind(step);
  const raw = step as unknown as Record<string, unknown>;
  const action = (expr: string): string[] => emitActionLines(indent, expr, raw['expect'] as Expect | undefined, out);
  const on = (): string => bundleToLocator(kind === 'select' ? { ...(raw[kind] as Target), tag: 'select' } : (raw[kind] as Target), out);
  const value = (): string => valueExprFor(raw['value'] as string);

  switch (kind) {
    case 'open':
    case 'goto':
      return action(`page.goto(${valueExprFor(raw[kind] as string)})`);
    case 'back':
      return action('page.goBack()');
    case 'forward':
      return action('page.goForward()');
    case 'reload':
      return action('page.reload()');
    case 'click':
    case 'dblclick':
    case 'hover':
      return action(`${on()}.${kind}()`);
    case 'check':
    case 'uncheck':
      return action(`${out.use('tick')}(${on()}, ${kind === 'check'})`);
    case 'fill':
      return (raw['fill'] as Target).tag === 'select' ? action(`${out.use('choose')}(${on()}, ${value()})`) : action(`${on()}.fill(${value()})`);
    case 'type':
      return action(`${on()}.pressSequentially(${value()})`);
    case 'upload':
      return action(`${on()}.setInputFiles(${value()})`);
    case 'select':
      return action(raw['by'] === 'value' ? `${on()}.selectOption({ value: ${value()} })` : `${out.use('choose')}(${on()}, ${value()})`);
    case 'press': {
      const key = valueExprFor(raw['press'] as string);
      const target = raw['target'] as Target | undefined;
      return action(target ? `${bundleToLocator(target, out)}.press(${key})` : `page.keyboard.press(${key})`);
    }
    case 'wait':
      return emitWait(indent, raw['wait'] as { text?: string; url?: string; ms?: number }, out);
    case 'assert':
      return emitAssert(indent, raw['assert'] as Condition, out);
    case 'if':
      return emitIf(indent, step as unknown as { if: Condition; then: FlowStep[]; else?: FlowStep[] }, out);
    case 'read': {
      const spec = raw['read'] as ReadSpec;
      const source = spec.target
        ? bundleToLocator(spec.target, out)
        : spec.region === undefined || spec.region === 'main'
          ? `page.getByRole('main').or(page.locator('body')).first()`
          : `page.locator('body')`;
      return [`${indent}const ${ident(step.as!)} = await ${source}.innerText();`];
    }
    case 'capture':
      return emitCapture(indent, ident(step.as!), raw['capture'] as CaptureSpec, out);
  }
}

function emitSteps(steps: FlowStep[], indent: string, out: Emitter): string[] {
  return steps.flatMap((step) => emitStep(step, indent, out));
}

export function envVarName(param: string): string {
  const name = param.replace(/[^a-zA-Z0-9]+/g, '_').toUpperCase();
  return TAKEN_ENV.has(name) ? `FLOW_${name}` : name;
}

/** Every step, those inside a branch included. */
function* allSteps(steps: FlowStep[]): Generator<FlowStep> {
  for (const step of steps) {
    yield step;
    const { then, else: otherwise } = step as { then?: FlowStep[]; else?: FlowStep[] };
    yield* allSteps([...(then ?? []), ...(otherwise ?? [])]);
  }
}

/** Declared params, plus those a hand-written flow only uses. */
function paramsOf(flow: Flow): Record<string, FlowParam> {
  const params: Record<string, FlowParam> = { ...flow.params };
  for (const step of flow.steps) {
    visitStepTexts(step, (text) => {
      for (const m of text.matchAll(PLACEHOLDER)) if (!Object.hasOwn(params, m[1]!)) params[m[1]!] = {};
    });
  }
  return params;
}

/** What the spec does not do like the flow, for whoever asked for it. */
export function exportNotes(flow: Flow): string[] {
  const notes: string[] = [];
  for (const step of allSteps(flow.steps)) {
    const kind: StepKind = stepKind(step);
    if (kind !== 'read') continue;
    const { find, max, region } = (step as unknown as { read: ReadSpec }).read;
    if (find !== undefined || max !== undefined || (region !== undefined && region !== 'main')) notes.push(`read ${step.as!}: the spec reads the whole text, without region, find or max`);
  }
  if (flow.tool?.login !== undefined) notes.push(`the spec does not log in: ${flow.tool.login} is not part of it`);
  return notes;
}

export function flowToPlaywright(flow: Flow): string {
  const looksBack = [...allSteps(flow.steps)].some((step) => {
    const raw = step as unknown as { assert?: Condition; if?: Condition; capture?: CaptureSpec };
    return raw.capture !== undefined || (raw.assert ?? raw.if)?.request !== undefined;
  });
  const out = new Emitter(looksBack);
  const steps = emitSteps(flow.steps, '  ', out);
  const helpers = [...out.helpers].map((h) => HELPERS[h]);

  const types = ['Frame', 'Locator', 'Page', 'Response'].filter((t) => helpers.some((h) => new RegExp(`: (?:Promise<)?${t}\\b`).test(h)) || (t === 'Response' && looksBack));
  const lines: string[] = [`import { test, expect } from '@playwright/test';`];
  if (types.length > 0) lines.push(`import type { ${types.join(', ')} } from '@playwright/test';`);
  lines.push('');

  const params = Object.entries(paramsOf(flow));
  for (const [name, def] of params) {
    const env = `process.env.${envVarName(name)}`;
    lines.push(`const ${ident(name)} = ${!def.secret && def.default !== undefined ? `${env} ?? ${JSON.stringify(def.default)}` : env};`);
  }
  if (params.length > 0) lines.push('');
  for (const helper of helpers) lines.push(helper, '');

  lines.push(`test(${JSON.stringify(flow.name)}, async ({ page }) => {`);
  for (const [name, def] of params) {
    if (def.secret || def.default === undefined) lines.push(`  if (${ident(name)} === undefined) throw new Error(${JSON.stringify(`set the environment variable ${envVarName(name)}`)});`);
  }
  if (looksBack) {
    lines.push('  const responses: Response[] = [];', '  let mark = 0;', "  page.context().on('response', (r) => responses.push(r));");
  }
  lines.push(...steps, '});', '');

  return lines.join('\n');
}
