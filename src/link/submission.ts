// Describes a submitted form the way the web does: this form of that page,
// these fields filled in, this button. The description is only used when it
// gives back exactly what the browser sent; a page that builds its request in
// script is recorded field by field instead.

import { quote } from '../format/text.ts';
import type { Binder } from './bind.ts';
import { similarNames } from './classify.ts';
import type { Anchor } from './trace.ts';
import type { Exchange } from './traffic.ts';
import { actionUrl, formParts, matchingForms, parseForms, rowText, type PageForm, type PageForms, type SentPart } from './runtime/forms.ts';
import type { FormRef, RecipePart, Submission } from './runtime/types.ts';

/** A path with ids as `*`: the same form of the next run has another id in its address. */
export function pathPattern(pathname: string, keep: Set<string> = new Set()): string {
  return pathname.split('/').map((s) => (/[0-9]/.test(s) && !keep.has(s) ? '*' : s)).join('/');
}

export interface SubmissionInput {
  params: Record<string, string>;
  uploads: Record<string, string>;
  literals: Set<string>;
  anchors: Anchor[];
}

interface Sent {
  name: string;
  value: string;
  /** Upload parameter it carries. */
  upload?: string;
  /** A file input left alone. */
  empty?: true;
}

const plain = (text: string): string => text.replace(/\r\n?/g, '\n');
const comparable = (parts: SentPart[] | Sent[]): string => JSON.stringify(parts.map((p) => [p.name, 'empty' in p && p.empty ? '' : plain(p.value ?? '')]));

function sentParts(exchange: Exchange, uploads: Record<string, string>): Sent[] | undefined {
  const { body } = exchange;
  if (body.kind === 'form') return body.fields;
  if (body.kind !== 'multipart') return undefined;
  return body.parts.map((p) => {
    if (p.filename === undefined) return { name: p.name, value: p.value };
    if (p.filename === '') return { name: p.name, value: '', empty: true };
    const upload = uploads[p.filename];
    return { name: p.name, value: p.filename, ...(upload === undefined ? {} : { upload }) };
  });
}

/** What the flow changed in a form, as recorded values. */
interface Changes {
  set: Sent[];
  drop: string[];
  button?: { name: string; value: string };
}

function changesOf(form: PageForm, sent: Sent[]): Changes {
  const fields = form.controls.filter((c) => c.kind !== 'button');
  const names = [...new Set(fields.map((c) => c.name))];
  const button = form.controls.find((c) => c.kind === 'button' && !names.includes(c.name) && sent.some((s) => s.name === c.name && s.value === c.values[0]));
  const changes: Changes = { set: [], drop: [], ...(button ? { button: { name: button.name, value: button.values[0]! } } : {}) };
  for (const name of names) {
    const values = sent.filter((s) => s.name === name);
    const controls = fields.filter((c) => c.name === name);
    const untouched = controls.flatMap((c) => (c.kind === 'file' ? [''] : c.values.map(plain)));
    if (JSON.stringify(values.map((v) => (v.empty ? '' : v.value))) === JSON.stringify(untouched)) continue;
    if (values.length === 0) changes.drop.push(name);
    else changes.set.push(...values);
  }
  // Fields a script of the page added.
  changes.set.push(...sent.filter((s) => !names.includes(s.name) && s.name !== button?.name));
  return changes;
}

/** A field the caller did fill in, with the value the page already had. */
function filledWithDefault(form: PageForm, page: PageForms, sent: Sent[], changes: Changes, input: SubmissionInput): Sent[] {
  const chosen = new Set(changes.set.map((s) => s.name));
  const visible = form.controls.filter((c) => c.kind === 'field' && !c.hidden && !chosen.has(c.name));
  const extra = new Set<string>();
  const labels = (name: string, value: string): string[] => page.selects.filter((s) => s.name === name).flatMap((s) => s.options).filter((o) => o.value === value).map((o) => o.label);
  for (const control of visible) {
    // `select: Tasks` when Tasks was already chosen: next time it may not be.
    if (sent.some((s) => s.name === control.name && labels(control.name, s.value).some((l) => input.literals.has(l) || Object.values(input.params).includes(l)))) extra.add(control.name);
  }
  for (const [param, value] of Object.entries(input.params)) {
    if (value === '' || changes.set.some((s) => s.value === value)) continue;
    const alike = visible.filter((c) => sent.some((s) => s.name === c.name && s.value === plain(value)));
    const field = alike.find((c) => similarNames(c.name, param)) ?? (alike.length === 1 ? alike[0] : undefined);
    if (field) extra.add(field.name);
  }
  return sent.filter((s) => extra.has(s.name));
}

/** The option the author chose by its text, read again from the page of each run. */
function selectTemplate(binder: Binder, source: number, page: PageForms, sent: Sent, input: SubmissionInput): string | undefined {
  const options = page.selects.filter((s) => s.name === sent.name).flatMap((s) => s.options);
  const option = options.find((o) => o.value === sent.value);
  if (!option) return undefined;
  const param = Object.entries(input.params).find(([, v]) => v === option.label || v === option.value);
  const text = param ? `{{${param[0]}}}` : input.literals.has(option.label) && !option.label.includes('{{') ? option.label : undefined;
  return text === undefined ? undefined : `{{${binder.addRule(source, sent.name, { select: sent.name, option: text })}}}`;
}

/** The text that tells this form's row from the others, chosen by the author. */
function rowAnchor(html: string, page: PageForms, pageUrl: string, method: string, ref: FormRef, form: PageForm, anchors: Anchor[]): Anchor | undefined {
  const row = rowText(html, form)?.toLowerCase();
  return row === undefined ? undefined : anchors.find((a) => {
    if (a.text.length < 2 || !row.includes(a.text.toLowerCase())) return false;
    const found = matchingForms(html, page, pageUrl, method, ref, [], a.text);
    return found.length === 1 && found[0] === form;
  });
}

/** The submission of `exchanges[index]`, or undefined when no form of an earlier page explains it. */
export function describeSubmission(exchanges: Exchange[], index: number, binder: Binder, input: SubmissionInput): Submission | undefined {
  const exchange = exchanges[index]!;
  const sent = exchange.document && exchange.write ? sentParts(exchange, input.uploads) : undefined;
  if (!sent) return undefined;

  for (let source = index - 1; source >= 0; source--) {
    const { response, document, id } = exchanges[source]!;
    if (!document || !response.html) continue;
    const page = parseForms(response.text!);
    const method = exchange.head.method.toUpperCase();
    const target = exchange.url.href.replace(/#.*$/, '');
    const goesThere = (form: PageForm): boolean =>
      [form, ...form.controls.filter((c) => c.kind === 'button' && c.action !== undefined).map((c) => ({ action: c.action! }))].some((f) => actionUrl(page, f, response.url).replace(/#.*$/, '') === target);
    const explained = page.forms
      .filter((f) => f.method === method && f.multipart === (exchange.body.kind === 'multipart') && goesThere(f))
      .map((form) => ({ form, changes: changesOf(form, sent) }))
      .filter(({ form, changes }) => {
        try {
          return comparable(formParts(form, changes)) === comparable(sent);
        } catch {
          return false;
        }
      })
      // Of several forms that could have sent this, the one that needed the least filling in.
      .sort((a, b) => a.changes.set.length + a.changes.drop.length - b.changes.set.length - b.changes.drop.length);
    const best = explained[0];
    if (!best) continue;

    const { form, changes } = best;
    const ref: FormRef = { action: pathPattern(new URL(actionUrl(page, form, response.url)).pathname, input.literals) };
    if (form.id !== undefined) ref.id = /[0-9]{3,}/.test(form.id) ? undefined : form.id;
    if (ref.id === undefined) delete ref.id;
    const names = changes.button ? [changes.button.name] : [];
    const alike = matchingForms(response.text!, page, response.url, method, ref, names, undefined);
    if (alike.length !== 1) {
      const anchor = rowAnchor(response.text!, page, response.url, method, ref, form, input.anchors);
      if (!anchor) {
        binder.refuse(`uses one of ${alike.length} forms to ${quote(ref.action)} that are alike, and nothing the flow says tells which: link a run where a param or the button's name says the row`);
        return undefined;
      }
      ref.near = anchor.template;
    }

    changes.set.push(...filledWithDefault(form, page, sent, changes, input));
    const submission: Submission = { page: id, form: ref };
    if (changes.button) submission.button = changes.button;
    if (changes.drop.length > 0) submission.drop = changes.drop;
    const set = changes.set.map((s): RecipePart => {
      if (s.upload !== undefined) return { name: s.name, file: `{{${s.upload}}}` };
      return { name: binder.name(s.name), value: selectTemplate(binder, source, page, s, input) ?? binder.value(s.value, s.name) };
    });
    if (set.length > 0) submission.set = set;
    return submission;
  }
  return undefined;
}
