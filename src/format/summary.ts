// Builds the EffectSummary an action carries and renders it as the one-line
// outcome the "Actions with effect summary" requirement calls for.

import type { ActionRecord, EffectSummary, RequestRecord, SentWrite, TraceEvent } from '../core/types.ts';
import type { PageDiff } from '../perception/page-diff.ts';
import { isSensitiveFieldName } from '../security/redact.ts';
import { isWriteMethod } from '../security/rules.ts';
import { plural, quote, sanitize } from './text.ts';
import { shortUrl } from './output.ts';
import { formatSize } from '../engine/downloads.ts';

export interface SummaryInput {
  action: ActionRecord;
  attributedRequests: RequestRecord[];
  attributedEvents: TraceEvent[];
  hiddenBackground: number;
  hiddenUnattributed: number;
  newElements: number;
  /** Absent when the page could not be read on both sides of the action. */
  page?: PageDiff;
  /** Why it could not. */
  unread?: string;
  blocked?: string;
}

/** `confirm «Delete it?» dismissed`: what kind of dialog it was decides
 * whether anything was answered at all. */
export function describeDialog(data: Record<string, unknown>): string {
  const d = data as { kind?: string; message: string; handled: 'accepted' | 'dismissed'; text?: string };
  const message = quote(d.message);
  if (d.kind === 'alert') return `alert ${message}`;
  if (d.kind === 'beforeunload') return `leave-page warning ${d.handled}${d.handled === 'dismissed' ? ': still on the page' : ''}`;
  if (d.kind === 'prompt' && d.handled === 'accepted') return `prompt ${message} answered ${quote(d.text)}`;
  return `${d.kind ?? 'dialog'} ${message} ${d.handled}`;
}

/** Where a download was saved, or why it was not. */
export function describeDownload(data: Record<string, unknown>): string {
  const d = data as { filename: string; path?: string; size?: number; failure?: string };
  if (d.failure !== undefined) return `download ${quote(d.filename)} failed (${sanitize(d.failure, 80)})`;
  return `download ${quote(d.path ?? d.filename, 400)}${d.size === undefined ? '' : ` ${formatSize(d.size)}`}`;
}

/** An image written into the page itself was never asked of anybody. */
export const wentOut = (r: RequestRecord): boolean => !r.url.startsWith('data:');
/** Appeared elements are named up to this many; past it, only counted. */
const NAME_ELEMENTS = 3;
const NAME_STATES = 3;
const NAME_TEXTS = 2;
const NAME_KEYS = 3;
const NAME_WRITES = 3;

function sentWrite(r: RequestRecord): SentWrite {
  const write: SentWrite = { id: r.id, method: r.method, url: r.url };
  if (r.status !== undefined) write.status = r.status;
  if (r.failed) write.failed = true;
  return write;
}

/** Adds requests that arrived after the action's window closed. */
export function withLateRequests(summary: EffectSummary, late: RequestRecord[]): EffectSummary {
  const failed = new Map(summary.failed.map((f) => [f.status, f.count]));
  for (const r of late) {
    const key = failureOf(r);
    if (key !== undefined) failed.set(key, (failed.get(key) ?? 0) + 1);
  }
  return {
    ...summary,
    requests: summary.requests + late.length,
    failed: sortFailed(failed),
    writes: [...(summary.writes ?? []), ...late.filter((r) => isWriteMethod(r.method)).map(sentWrite)],
  };
}

function failureOf(r: RequestRecord): number | 'failed' | undefined {
  if (r.failed) return 'failed';
  return r.status !== undefined && r.status >= 400 ? r.status : undefined;
}

function sortFailed(counts: Map<number | 'failed', number>): EffectSummary['failed'] {
  return [...counts].map(([status, count]) => ({ status, count })).sort((a, b) => failedSortKey(a.status) - failedSortKey(b.status));
}

/** True when `a` and `b` differ by origin, pathname or search (hash ignored). */
function differsBySignificantPart(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return `${ua.origin}${ua.pathname}${ua.search}` !== `${ub.origin}${ub.pathname}${ub.search}`;
  } catch {
    return a !== b;
  }
}

function navigationTarget(action: ActionRecord): string | undefined {
  if (!action.urlAfter) return undefined;
  return differsBySignificantPart(action.urlAfter, action.urlBefore) ? action.urlAfter : undefined;
}

/** Sort key: numeric statuses descending, 'failed' always last. */
function failedSortKey(status: number | 'failed'): number {
  return status === 'failed' ? Number.POSITIVE_INFINITY : -status;
}

export function buildSummary(input: SummaryInput): EffectSummary {
  const { action, attributedEvents, hiddenBackground, hiddenUnattributed, newElements, blocked } = input;
  const attributedRequests = input.attributedRequests.filter(wentOut);

  const failedCounts = new Map<number | 'failed', number>();
  for (const req of attributedRequests) {
    const key = failureOf(req);
    if (key !== undefined) failedCounts.set(key, (failedCounts.get(key) ?? 0) + 1);
  }
  const failed = sortFailed(failedCounts);

  let cookiesAdded = 0;
  let cookiesChanged = 0;
  let cookiesRemoved = 0;
  let consoleErrors = 0;
  const dialogs: string[] = [];
  const tabsOpened: string[] = [];
  const downloads: string[] = [];
  const downloadFiles: string[] = [];
  const started = new Map<number, string>();
  const blockedWrites: string[] = [];
  const blockedRequests: string[] = [];
  const heldWrites: string[] = [];
  const wsSent: string[] = [];
  const otherWrites: string[] = [];
  const storage: string[] = [];
  const tabsClosed: string[] = [];
  const wsOpened: string[] = [];
  let crashed = false;
  let dom: EffectSummary['dom'];
  // Writes the recorder saw are already in «N req».
  const counted = new Map<string, number>();
  for (const r of attributedRequests) counted.set(`${r.method} ${r.url}`, (counted.get(`${r.method} ${r.url}`) ?? 0) + 1);
  let blockedState: string | undefined;

  for (const event of attributedEvents) {
    switch (event.type) {
      case 'cookie_diff': {
        const d = event.data as { added: string[]; changed: string[]; removed: string[] };
        cookiesAdded += d.added.length;
        cookiesChanged += d.changed.length;
        cookiesRemoved += d.removed.length;
        break;
      }
      case 'storage_diff': {
        const d = event.data as { added: string[]; changed: string[]; removed: string[] };
        storage.push(...d.added.map((k) => `+${k}`), ...d.changed.map((k) => `~${k}`), ...d.removed.map((k) => `-${k}`));
        break;
      }
      case 'tab_close':
        tabsClosed.push(event.tabId);
        break;
      case 'crash':
        crashed = true;
        break;
      case 'dom_delta':
        dom = event.data as unknown as EffectSummary['dom'];
        break;
      case 'ws_open': {
        const d = event.data as { url: string };
        wsOpened.push(URL.canParse(d.url) ? new URL(d.url).host : d.url);
        break;
      }
      case 'console': {
        const d = event.data as { level: string };
        if (d.level === 'error') consoleErrors++;
        break;
      }
      case 'exception':
        consoleErrors++;
        break;
      case 'dialog': {
        dialogs.push(describeDialog(event.data));
        break;
      }
      case 'tab_open': {
        const d = event.data as { tabId: string };
        tabsOpened.push(d.tabId);
        break;
      }
      case 'download': {
        const d = event.data as { filename: string; key?: number; failure?: string };
        if (d.failure === undefined) downloads.push(d.filename);
        downloadFiles.push(describeDownload(event.data));
        if (d.key !== undefined) started.delete(d.key);
        break;
      }
      case 'download_start': {
        const d = event.data as { key: number; filename: string };
        started.set(d.key, d.filename);
        break;
      }
      case 'blocked_write': {
        const d = event.data as { host: string };
        blockedWrites.push(d.host);
        break;
      }
      case 'blocked_request': {
        blockedRequests.push((event.data as { host: string }).host);
        break;
      }
      case 'held_write': {
        heldWrites.push((event.data as { what: string }).what);
        break;
      }
      case 'ws_sent': {
        const d = event.data as { url: string };
        wsSent.push(URL.canParse(d.url) ? new URL(d.url).host : d.url);
        break;
      }
      case 'write_sent': {
        const d = event.data as { method: string; url: string; held?: string };
        if (d.held !== undefined) break; // an approved write: the action itself says so
        const key = `${d.method} ${d.url}`;
        const left = counted.get(key) ?? 0;
        if (left > 0) counted.set(key, left - 1);
        else otherWrites.push(URL.canParse(d.url) ? new URL(d.url).host : d.url);
        break;
      }
      case 'blocked_state': {
        const d = event.data as { reason: string };
        blockedState = d.reason;
        break;
      }
      default:
        break;
    }
  }

  const navigatedTo = navigationTarget(action);
  const summary: EffectSummary = {
    navigatedTo,
    requests: attributedRequests.length,
    failed,
    cookies: { added: cookiesAdded, changed: cookiesChanged, removed: cookiesRemoved },
    newElements,
    consoleErrors,
    dialogs,
    tabsOpened,
    downloads,
    ...(downloadFiles.length > 0 ? { downloadFiles } : {}),
    ...(started.size > 0 ? { downloading: [...started.values()] } : {}),
    blockedWrites,
    ...(blockedRequests.length > 0 ? { blockedRequests } : {}),
    ...(heldWrites.length > 0 ? { heldWrites } : {}),
    wsSent,
    otherWrites,
    blocked: blocked ?? blockedState,
    hiddenBackground,
    hiddenUnattributed,
  };
  const writes = attributedRequests.filter((r) => isWriteMethod(r.method)).map(sentWrite);
  if (writes.length > 0) summary.writes = writes;
  if (storage.length > 0) summary.storage = storage;
  if (tabsClosed.length > 0) summary.tabsClosed = tabsClosed;
  if (wsOpened.length > 0) summary.wsOpened = wsOpened;
  if (crashed) summary.crashed = true;
  if (dom !== undefined) summary.dom = dom;
  if (input.unread !== undefined) summary.unread = input.unread;
  if (navigatedTo === undefined && action.urlAfter !== undefined && action.urlAfter !== action.urlBefore) summary.hash = new URL(action.urlAfter).hash || '#';
  if (input.page !== undefined) addPageDiff(summary, input.page);
  return summary;
}

/** After a navigation everything is new, so only what the new page announces
 * (an alert, a status) is worth saying. */
function addPageDiff(summary: EffectSummary, page: PageDiff): void {
  const navigated = summary.navigatedTo !== undefined;
  const says = navigated ? page.announced : page.says;
  if (says.length > 0) summary.says = says;
  if (page.appeared.length > 0 && page.appeared.length <= NAME_ELEMENTS) summary.appeared = page.appeared;
  if (navigated) return;
  if (page.gone.length > 0) summary.gone = page.gone;
  if (page.removed > 0) summary.removedElements = page.removed;
  if (page.states.length > 0) summary.states = page.states;
}

function cookiePart(cookies: EffectSummary['cookies']): string | undefined {
  const all: [string, number][] = [
    ['+', cookies.added],
    ['~', cookies.changed],
    ['-', cookies.removed],
  ];
  const kinds = all.filter(([, n]) => n > 0);
  if (kinds.length === 0) return undefined;
  if (kinds.length === 1) {
    const [sign, n] = kinds[0]!;
    return `${sign}${n} ${n === 1 ? 'cookie' : 'cookies'}`;
  }
  const total = kinds.reduce((sum, [, n]) => sum + n, 0);
  const prefix = kinds.map(([sign, n]) => `${sign}${n}`).join(' ');
  return `${prefix} ${total === 1 ? 'cookie' : 'cookies'}`;
}

function some<T>(items: T[], max: number, show: (item: T) => string, separator = ', '): string {
  const more = items.length > max ? ` +${String(items.length - max)}` : '';
  return `${items.slice(0, max).map(show).join(separator)}${more}`;
}

/** `POST /order (no answer yet)`. */
export function formatWrite(w: SentWrite, base?: string): string {
  return `${sanitize(w.method)} ${shortUrl(w.url, base)} (${w.failed ? 'failed' : (w.status ?? 'no answer yet')})`;
}

export function stateText(s: NonNullable<EffectSummary['states']>[number]): string {
  const who = `[${s.ref}] ${s.role} ${quote(s.name, 40)}`;
  if (s.text === undefined) return `${who} ${s.state}`;
  // A field named like a credential may have been filled in by the page itself.
  if (s.state === '=' && isSensitiveFieldName(s.name)) return `${who} changed`;
  return `${who} ${s.state} ${quote(s.text, 40)}`;
}

/** What the page shows differently. */
function pageParts(summary: EffectSummary): string[] {
  const parts: string[] = [];
  if (summary.says?.length) parts.push(`says ${some(summary.says, NAME_TEXTS, (t) => quote(t), ' ')}`);
  if (summary.states?.length) parts.push(some(summary.states, NAME_STATES, stateText));
  // What went away matters when nothing took its place: a deleted row.
  if (!summary.says?.length && summary.gone?.length) parts.push(`gone ${some(summary.gone, NAME_TEXTS, (t) => quote(t), ' ')}`);
  else if (!summary.says?.length && summary.newElements === 0 && summary.removedElements) parts.push(`${plural(summary.removedElements, 'element')} gone`);
  return parts;
}

function summaryParts(summary: EffectSummary, base?: string, failedAction = false): string[] {
  const parts: string[] = [];

  if (summary.navigatedTo) parts.push(`→ ${shortUrl(summary.navigatedTo, base)}`);
  else if (summary.hash !== undefined) parts.push(`→ ${sanitize(summary.hash, 80)}`);

  if (summary.requests > 0) {
    const failedPart =
      summary.failed.length > 0 ? ` (${summary.failed.map((f) => `${f.count}× ${f.status}`).join(', ')})` : '';
    parts.push(`${summary.requests} req${failedPart}`);
  }

  if (failedAction && summary.writes?.length) {
    parts.push(`${plural(summary.writes.length, 'write')} sent: ${some(summary.writes, NAME_WRITES, (w) => formatWrite(w, base))}`);
  } else {
    const unanswered = (summary.writes ?? []).filter((w) => w.status === undefined && !w.failed);
    if (unanswered.length > 0) parts.push(`no answer yet: ${some(unanswered, NAME_WRITES, (w) => `${sanitize(w.method)} ${shortUrl(w.url, base)}`)}`);
  }

  const cookies = cookiePart(summary.cookies);
  if (cookies) parts.push(cookies);

  if (summary.storage?.length) parts.push(`storage ${some(summary.storage, NAME_KEYS, (k) => sanitize(k, 40), ' ')}`);

  if (summary.appeared?.length) parts.push(`new: ${some(summary.appeared, NAME_ELEMENTS, (e) => `[${e.ref}] ${e.role} ${quote(e.name, 40)}`)}`);
  else if (summary.newElements > 0) parts.push(plural(summary.newElements, 'new element'));

  parts.push(...pageParts(summary));

  if (summary.consoleErrors > 0) parts.push(`console: ${plural(summary.consoleErrors, 'error')}`);

  for (const dialog of summary.dialogs) parts.push(dialog);

  for (const tabId of summary.tabsOpened) parts.push(`opened tab ${tabId} (rastro tabs --select ${tabId})`);

  for (const tabId of summary.tabsClosed ?? []) parts.push(`closed tab ${tabId}`);

  if (summary.crashed) parts.push('the page crashed');

  parts.push(...(summary.downloadFiles ?? summary.downloads.map((name) => `download ${quote(name)}`)));
  for (const name of summary.downloading ?? []) parts.push(`downloading ${quote(name)} (rastro wait --download)`);

  if (summary.blockedWrites.length > 0) {
    const hosts = [...new Set(summary.blockedWrites)];
    parts.push(`${plural(summary.blockedWrites.length, 'write')} blocked (${hosts.join(', ')})`);
  }

  if (summary.blockedRequests && summary.blockedRequests.length > 0) {
    parts.push(`${plural(summary.blockedRequests.length, 'request')} blocked (${[...new Set(summary.blockedRequests)].join(', ')})`);
  }

  for (const what of summary.heldWrites ?? []) {
    const id = what.split(' ', 1)[0]!;
    parts.push(`write held, not sent: ${what} (rastro approve ${id}, or deny ${id})`);
  }

  if (summary.otherWrites && summary.otherWrites.length > 0) {
    parts.push(`${plural(summary.otherWrites.length, 'write')} sent from another frame or worker (${[...new Set(summary.otherWrites)].join(', ')})`);
  }

  if (summary.wsOpened?.length) parts.push(`websocket opened (${[...new Set(summary.wsOpened)].join(', ')})`);

  if (summary.wsSent && summary.wsSent.length > 0) {
    parts.push(`${plural(summary.wsSent.length, 'websocket message')} sent (${[...new Set(summary.wsSent)].join(', ')})`);
  }

  if (summary.blocked) parts.push(`blocked: ${summary.blocked}`);

  if (summary.unread) parts.push(`the page after it could not be read: ${summary.unread}`);

  if (parts.length === 0 && summary.dom) {
    const { added, removed, attributes } = summary.dom;
    const changed = [added + removed > 0 ? plural(added + removed, 'node') : '', attributes > 0 ? plural(attributes, 'attribute or text', 'attributes or texts') : ''].filter(Boolean);
    parts.push(`page changed (${changed.join(', ')})`);
  }

  return parts;
}

/** Something left the browser: repeating the action could send it twice. */
function sentSomething(summary: EffectSummary): boolean {
  return [summary.writes, summary.otherWrites, summary.wsSent].some((w) => w !== undefined && w.length > 0);
}

/**
 * The outcome line. `no effects` is a claim, not a default: it is printed only
 * when everything was looked at and nothing happened. What was seen and could
 * not be explained is said instead.
 */
export function formatSummary(
  actionId: number,
  summary: EffectSummary | undefined,
  opts: { error?: string; base?: string; extra?: string[] } = {},
): string {
  const parts = [...(summary ? summaryParts(summary, opts.base, opts.error !== undefined) : []), ...(opts.extra ?? [])];
  if (parts.length === 0 && (summary !== undefined || opts.error === undefined)) {
    const unexplained = summary?.hiddenUnattributed ?? 0;
    parts.push(unexplained > 0 ? `no attributed effects · ${String(unexplained)} unattributed (rastro effects ${String(actionId)} --all)` : 'no effects');
  }
  if (opts.error !== undefined) {
    if (summary && sentSomething(summary)) parts.push('do not retry before checking');
    return [`#${String(actionId)} ✗ ${opts.error}`, ...parts].join(' · ');
  }
  const sep = parts[0]!.startsWith('→') ? ' ' : ' · ';
  return `#${String(actionId)}${sep}${parts.join(' · ')}`;
}

/** What a failed step of a flow adds to its reason: only what left. */
export function formatSent(summary: EffectSummary, base?: string): string {
  if (!sentSomething(summary)) return '';
  const sent: string[] = (summary.writes ?? []).map((w) => formatWrite(w, base));
  sent.push(...(summary.otherWrites ?? []), ...(summary.wsSent ?? []).map((host) => `websocket ${host}`));
  return `${plural(sent.length, 'write')} sent: ${some(sent, NAME_WRITES, (t) => t)}`;
}
