// What a browser sends when a form is submitted, worked out from the page's
// HTML: which controls count, their defaults, their order. A recipe names the
// form and what the flow filled in; everything else comes from the page of the
// current run, so a new token, a new hidden field or renumbered options are
// sent the way the browser would.

import { landsOn } from './checks.ts';
import { decodeEntities, visibleText } from './text.ts';
import { fill, type Resolve } from './template.ts';
import type { FormRef, RecipePart, Submission } from './types.ts';

export interface Control {
  name: string;
  /** Values it sends as the page came; empty when it sends nothing (an unchecked box). */
  values: string[];
  kind: 'field' | 'file' | 'button';
  action?: string;
  /** Nobody could have filled it in. */
  hidden?: true;
}

export interface SelectOption {
  value: string;
  label: string;
}

export interface PageForm {
  id?: string;
  action?: string;
  method: string;
  multipart: boolean;
  controls: Control[];
  /** Where it sits in the page. */
  start: number;
  end: number;
}

export interface PageForms {
  base?: string;
  forms: PageForm[];
  inputs: Record<string, string>[];
  selects: { name: string; options: SelectOption[] }[];
}

const ATTRIBUTES = `((?:"[^"]*"|'[^']*'|[^"'<>])*)`;
const RAW_TEXT = 'script|style|template|noscript|textarea|title|iframe';
const TAG = new RegExp(`<!--[^]*?(?:-->|$)|<(${RAW_TEXT})\\b${ATTRIBUTES}>([^]*?)(?:</\\1\\s*>|$)|<(/?)([a-z][a-z0-9-]*)${ATTRIBUTES}>`, 'gi');
const ATTRIBUTE = /([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/g;

function attributesOf(text: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const m of text.matchAll(ATTRIBUTE)) out[m[1]!.toLowerCase()] ??= decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  return out;
}

const collapse = (text: string): string => decodeEntities(text.replace(/<[^<>]*>/g, '')).replace(/\s+/g, ' ').trim();

export function parseForms(html: string): PageForms {
  const page: PageForms = { forms: [], inputs: [], selects: [] };
  const elsewhere: { form: string; control: Control }[] = [];
  let form: PageForm | undefined;
  let disabledDepth = 0;
  const fieldsets: boolean[] = [];
  let select: { name: string; attrs: Record<string, string>; options: (SelectOption & { selected: boolean; disabled: boolean })[] } | undefined;
  let option: { attrs: Record<string, string>; start: number } | undefined;

  const add = (attrs: Record<string, string>, control: Control): void => {
    if (!control.name || 'disabled' in attrs || disabledDepth > 0) return;
    if (attrs['form'] !== undefined) elsewhere.push({ form: attrs['form'], control });
    else form?.controls.push(control);
  };
  const closeOption = (end: number): void => {
    if (!option || !select) return;
    const text = collapse(html.slice(option.start, end));
    const label = option.attrs['label'] || text;
    select.options.push({ value: option.attrs['value'] ?? text, label, selected: 'selected' in option.attrs, disabled: 'disabled' in option.attrs });
    option = undefined;
  };
  const closeSelect = (end: number): void => {
    if (!select) return;
    closeOption(end);
    const multiple = 'multiple' in select.attrs;
    let chosen = select.options.filter((o) => o.selected);
    if (!multiple) {
      const fallback = Number(select.attrs['size'] ?? 1) > 1 ? undefined : select.options.find((o) => !o.disabled);
      const last = chosen.at(-1) ?? fallback;
      chosen = last ? [last] : [];
    }
    page.selects.push({ name: select.name, options: select.options.map(({ value, label }) => ({ value, label })) });
    add(select.attrs, { name: select.name, values: chosen.filter((o) => !o.disabled).map((o) => o.value), kind: 'field' });
    select = undefined;
  };

  for (const m of html.matchAll(TAG)) {
    const at = m.index;
    if (m[1] !== undefined) {
      if (m[1].toLowerCase() !== 'textarea') continue;
      const attrs = attributesOf(m[2]!);
      add(attrs, { name: attrs['name'] ?? '', values: [decodeEntities(m[3]!.replace(/^\r?\n/, ''))], kind: 'field' });
      continue;
    }
    if (m[5] === undefined) continue;
    const closing = m[4] === '/';
    const tag = m[5].toLowerCase();
    if (closing) {
      if (tag === 'form' && form) {
        form.end = at;
        form = undefined;
      } else if (tag === 'select') closeSelect(at);
      else if (tag === 'option' || tag === 'optgroup') closeOption(at);
      else if (tag === 'fieldset' && fieldsets.pop()) disabledDepth--;
      continue;
    }
    const attrs = attributesOf(m[6]!);
    if (tag === 'base') {
      page.base ??= attrs['href'];
    } else if (tag === 'form') {
      if (form) continue;
      form = { method: (attrs['method'] ?? 'get').toUpperCase(), multipart: /multipart\/form-data/i.test(attrs['enctype'] ?? ''), controls: [], start: at, end: html.length };
      if (attrs['id']) form.id = attrs['id'];
      if (attrs['action']) form.action = attrs['action'].trim();
      page.forms.push(form);
    } else if (tag === 'fieldset') {
      const disabled = 'disabled' in attrs;
      fieldsets.push(disabled);
      if (disabled) disabledDepth++;
    } else if (tag === 'select') {
      closeSelect(at);
      select = { name: attrs['name'] ?? '', attrs, options: [] };
    } else if (tag === 'option') {
      closeOption(at);
      option = { attrs, start: at + m[0].length };
    } else if (tag === 'optgroup') {
      closeOption(at);
    } else if (tag === 'input') {
      page.inputs.push(attrs);
      const type = (attrs['type'] ?? 'text').toLowerCase();
      const control: Control = { name: attrs['name'] ?? '', values: [attrs['value'] ?? ''], kind: 'field' };
      if (type === 'checkbox' || type === 'radio') control.values = 'checked' in attrs ? [attrs['value'] ?? 'on'] : [];
      else if (type === 'file') control.kind = 'file';
      else if (type === 'submit') control.kind = 'button';
      else if (type === 'reset' || type === 'button' || type === 'image') continue;
      else if (type === 'hidden') control.hidden = true;
      if (attrs['formaction']) control.action = attrs['formaction'];
      add(attrs, control);
    } else if (tag === 'button' && (attrs['type'] ?? 'submit').toLowerCase() === 'submit') {
      const control: Control = { name: attrs['name'] ?? '', values: [attrs['value'] ?? ''], kind: 'button' };
      if (attrs['formaction']) control.action = attrs['formaction'];
      add(attrs, control);
    }
  }
  closeSelect(html.length);
  for (const { form: id, control } of elsewhere) page.forms.find((f) => f.id === id)?.controls.push(control);
  return page;
}

/** Text of the row or list item around a form, which is what tells ten "Delete" forms apart. */
export function rowText(html: string, form: PageForm): string | undefined {
  const before = html.slice(0, form.start);
  let row: { tag: string; start: number } | undefined;
  for (const tag of ['tr', 'li', 'article']) {
    const start = [...before.matchAll(new RegExp(`<${tag}\\b`, 'gi'))].at(-1)?.index ?? -1;
    if (start >= 0 && !new RegExp(`</${tag}\\s*>`, 'i').test(before.slice(start)) && start > (row?.start ?? -1)) row = { tag, start };
  }
  if (!row) return undefined;
  const after = html.slice(form.end).search(new RegExp(`</${row.tag}\\s*>`, 'i'));
  return visibleText(html.slice(row.start, after < 0 ? html.length : form.end + after));
}

export function actionUrl(page: PageForms, form: { action?: string }, pageUrl: string): string {
  return new URL(form.action ?? pageUrl, page.base === undefined || form.action === undefined ? pageUrl : new URL(page.base, pageUrl)).href;
}

/** Forms of the page a reference fits: by id, by the text of its row and by
 * the fields it must have; the recorded action decides only when it still exists. */
export function matchingForms(html: string, page: PageForms, pageUrl: string, method: string, ref: FormRef, names: string[], near: string | undefined): PageForm[] {
  let found = page.forms.filter((f) => f.method === method && names.every((n) => f.controls.some((c) => c.name === n)));
  if (ref.id !== undefined) found = found.filter((f) => f.id === ref.id);
  const same = found.filter((f) => landsOn(ref.action, new URL(actionUrl(page, f, pageUrl)).origin + new URL(actionUrl(page, f, pageUrl)).pathname));
  if (same.length > 0) found = same;
  if (near !== undefined) {
    const wanted = near.replace(/\s+/g, ' ').trim().toLowerCase();
    found = found.filter((f) => rowText(html, f)?.toLowerCase().includes(wanted));
  }
  return found;
}

export interface SentPart extends RecipePart {
  /** A file input nobody filled in: browsers still send an empty part. */
  empty?: true;
}

/** What the form sends, in page order, once `set`, `drop` and the button are applied. */
export function formParts(form: PageForm, submit: Pick<Submission, 'button' | 'set' | 'drop'>): SentPart[] {
  const set = submit.set ?? [];
  const out: SentPart[] = [];
  const done = new Set<string>(submit.drop ?? []);
  let pressed = submit.button;
  for (const control of form.controls) {
    if (control.kind === 'button') {
      if (pressed && control.name === pressed.name && control.values[0] === pressed.value) {
        out.push({ ...pressed });
        pressed = undefined;
      }
      continue;
    }
    if (done.has(control.name)) continue;
    const given = set.filter((s) => s.name === control.name);
    if (given.length > 0) {
      out.push(...given);
      done.add(control.name);
    } else if (control.kind === 'file') {
      out.push({ name: control.name, value: '', empty: true });
    } else {
      out.push(...control.values.map((value) => ({ name: control.name, value })));
    }
  }
  if (pressed) throw new Error(`the form no longer has the button ${pressed.name}=${pressed.value}`);
  out.push(...set.filter((s) => !done.has(s.name)));
  return out;
}

/** The submission of a recipe against the page of this run. */
export function submitForm(page: { html: string; url: string }, submit: Submission, method: string, resolve: Resolve): { url: string; multipart: boolean; parts: SentPart[] } {
  const parsed = parseForms(page.html);
  const filled: Pick<Submission, 'button' | 'set' | 'drop'> = {
    ...submit,
    set: (submit.set ?? []).map((s) => (s.file !== undefined ? { ...s, file: fill(s.file, resolve) } : { ...s, name: fill(s.name, resolve), value: fill(s.value ?? '', resolve) })),
  };
  const near = submit.form.near === undefined ? undefined : fill(submit.form.near, resolve);
  const names = submit.button ? [submit.button.name] : [];
  const found = matchingForms(page.html, parsed, page.url, method, submit.form, names, near);
  if (found.length !== 1) {
    const which = `${submit.form.id === undefined ? '' : `#${submit.form.id} `}to ${submit.form.action}${near === undefined ? '' : ` in the row with ${JSON.stringify(near)}`}`;
    throw new Error(found.length === 0 ? `the page no longer has the form ${which}` : `${found.length} forms of the page fit ${which}`);
  }
  const form = found[0]!;
  const button = submit.button && form.controls.find((c) => c.kind === 'button' && c.name === submit.button!.name && c.values[0] === submit.button!.value);
  const url = actionUrl(parsed, button?.action === undefined ? form : { action: button.action }, page.url);
  return { url, multipart: form.multipart, parts: formParts(form, filled) };
}

export function inputValues(html: string, name: string): string[] {
  return parseForms(html).inputs.filter((a) => a['name'] === name && a['value'] !== undefined).map((a) => a['value']!);
}

/** The value of the option that reads `label`; its value works too, as in the browser. */
export function optionValue(html: string, select: string, label: string): string | undefined {
  const options = parseForms(html).selects.filter((s) => s.name === select).flatMap((s) => s.options);
  const wanted = label.replace(/\s+/g, ' ').trim();
  const hits = [...new Set((options.some((o) => o.label === wanted) ? options.filter((o) => o.label === wanted) : options.filter((o) => o.value === label)).map((o) => o.value))];
  return hits.length === 1 ? hits[0] : undefined;
}
