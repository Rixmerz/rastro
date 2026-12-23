// The session as one HTML file for a person: what was done, what each step
// caused and what was written where. Pure: the caller has already masked what
// it passes in, and masks the result once more.
//
// It opens anywhere without Rastro and loads nothing: no scripts, no fonts, no
// images. A page chose half of the words in it, so every one is escaped, and
// the policy in the head blocks whatever would slip through.

import type { ActionRecord, RequestRecord, TraceEvent } from '../core/types.ts';
import { formatSummary } from '../format/summary.ts';
import { shortUrl } from '../format/output.ts';
import { plural } from '../format/text.ts';

export interface ReportInput {
  session: string;
  startedAt: string;
  version: string;
  actions: ActionRecord[];
  requests: RequestRecord[];
  events: TraceEvent[];
}

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
const MAX_REQUESTS = 200;

function esc(text: unknown): string {
  return String(text ?? '')
    // Bidi and zero-width characters can make one address look like another.
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '�')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function clock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${String(Math.floor(s / 60))}:${String(s % 60).padStart(2, '0')}`;
}

function what(action: ActionRecord): string {
  const value = action.value === undefined || action.kind === 'open' || action.kind === 'goto' ? '' : ` <q>${esc(action.value)}</q>`;
  const target = action.kind === 'open' || action.kind === 'goto' ? esc(action.urlAfter ?? action.value ?? '') : esc(action.targetName ?? action.ref ?? '');
  return `<b>${esc(action.kind)}</b> ${target}${value}`;
}

function requestRow(r: RequestRecord, base: string): string {
  const write = !READS.has(r.method.toUpperCase());
  const status = r.failed !== undefined ? 'failed' : (r.status ?? '…');
  const bad = r.failed !== undefined || (r.status ?? 0) >= 400;
  return `<tr class="${write ? 'write' : ''}${bad ? ' bad' : ''}"><td>${esc(r.method)}</td><td>${esc(shortUrl(r.url, base))}</td><td>${esc(status)}</td></tr>`;
}

function step(action: ActionRecord, requests: RequestRecord[], events: TraceEvent[]): string {
  const line = formatSummary(action.id, action.summary, { base: action.urlBefore, ...(action.error !== undefined ? { error: action.error } : {}) });
  const blocked = events.filter((e) => e.type === 'blocked_write').map((e) => `<li>not sent: ${esc(e.data.method)} ${esc(shortUrl(String(e.data.url ?? ''), action.urlBefore))}</li>`);
  const shown = requests.slice(0, MAX_REQUESTS);
  const table =
    shown.length === 0
      ? ''
      : `<details><summary>${String(requests.length)} request${requests.length === 1 ? '' : 's'}</summary><table>${shown.map((r) => requestRow(r, action.urlBefore)).join('')}</table>${requests.length > shown.length ? `<p>…${String(requests.length - shown.length)} more</p>` : ''}</details>`;
  const cls = action.error !== undefined ? 'error' : blocked.length > 0 ? 'held' : '';
  return `<li id="a${String(action.id)}" class="${cls}"><time>${clock(action.t0)}</time> ${what(action)}${action.source === 'agent' ? '' : ` <small>${esc(action.source)}</small>`}<p>${esc(line)}</p>${blocked.length > 0 ? `<ul>${blocked.join('')}</ul>` : ''}${table}</li>`;
}

const STYLE = `:root{color-scheme:light dark}body{font:15px/1.5 system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem;overflow-wrap:anywhere}
h1{font-size:1.4rem;margin:0}header p,small,time{opacity:.7}ol{list-style:none;padding:0}ol>li{border-left:3px solid #8886;padding:.2rem 0 .6rem .9rem;margin:.6rem 0}
ol>li.error{border-color:#d33}ol>li.held{border-color:#d80}li p{margin:.1rem 0;font-family:ui-monospace,monospace;font-size:13px}time{font-variant-numeric:tabular-nums;margin-right:.4rem}
table{border-collapse:collapse;font:13px ui-monospace,monospace}td{padding:.1rem .8rem .1rem 0;vertical-align:top}tr.write td:first-child{font-weight:700}tr.bad td:last-child{color:#d33}summary{cursor:pointer}`;

export function toReport(input: ReportInput): string {
  const all = input.requests.filter((r) => !READS.has(r.method.toUpperCase()) && r.failed !== 'net::ERR_BLOCKED_BY_CLIENT');
  const writes = all.filter((r) => r.failed === undefined);
  const lost = all.length - writes.length;
  const hosts = [...new Set(writes.map((r) => (URL.canParse(r.url) ? new URL(r.url).host : r.url)))];
  const held = input.events.filter((e) => e.type === 'blocked_write').length;
  const errors = input.actions.filter((a) => a.error !== undefined).length;
  const facts = [
    plural(input.actions.length, 'action'),
    writes.length === 0 ? 'no writes sent' : `${plural(writes.length, 'write')} sent to ${hosts.join(', ')}`,
    `${plural(held, 'write')} held back`,
    ...(lost > 0 ? [`${plural(lost, 'write')} failed on the way`] : []),
    ...(errors > 0 ? [plural(errors, 'failed action')] : []),
  ];
  const steps = input.actions.map((a) =>
    step(
      a,
      input.requests.filter((r) => r.actionId === a.id),
      input.events.filter((e) => e.actionId === a.id),
    ),
  );
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width"><meta name="referrer" content="no-referrer">
<title>Rastro: ${esc(input.session)}</title><style>${STYLE}</style></head>
<body><header><h1>Session ${esc(input.session)}</h1><p>${esc(input.startedAt)} · ${esc(facts.join(' · '))}</p></header>
<ol>${steps.join('\n')}</ol>
<footer><small>Written by Rastro ${esc(input.version)}. Known secrets are masked; the rest is as the pages showed it.</small></footer></body></html>
`;
}
