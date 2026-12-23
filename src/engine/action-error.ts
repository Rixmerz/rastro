// One line for what stopped an action, and what to do about it. Playwright's
// own message is thirty lines of call log that quote page markup and repeat
// the typed value; the cause is one of a dozen, and this names it.

import { RastroError } from '../core/types.ts';
import { quote } from '../format/text.ts';

export interface FailedAction {
  kind: string;
  /** How the agent named the target: a ref, or `--text "…"`. */
  target?: string;
  value?: string;
}

const strip = (s: string): string =>
  s
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;]*m/g, '');

/** `<div id="veil" class="x">…</div>` as the short way to recognise it. */
function describeMarkup(markup: string): string {
  const tag = /^<([a-z0-9-]+)/i.exec(markup)?.[1]?.toLowerCase() ?? 'element';
  const id = /\sid="([^"]*)"/.exec(markup)?.[1];
  const cls = /\sclass="([^"]*)"/.exec(markup)?.[1]?.trim().split(/\s+/)[0];
  const text = /^<[^>]*>([^<]*)/.exec(markup)?.[1]?.replace(/…/g, '').trim();
  const name = id ? `#${id}` : cls ? `.${cls}` : '';
  return quote(`<${tag}${name}>${text ? ` ${text}` : ''}`, 80);
}

/** True once the browser was told to press, type or choose: from there on, a
 * timeout does not mean that nothing happened. */
export function wasPerformed(err: unknown): boolean {
  return /(?:click|tap|fill|drag|move and up) action done|performing (?:click|tap) action/i.test(err instanceof Error ? err.message : String(err));
}

/** Why the target could not be used, when the call log says so. */
export function blockerOf(err: unknown): 'covered' | 'disabled' | 'hidden' | 'readonly' | 'moving' | 'offscreen' | undefined {
  const message = strip(err instanceof Error ? err.message : String(err));
  const log = message.split(/\n*Call log:\n/)[1] ?? '';
  const last = log.split('\n').filter((l) => /intercepts pointer events|not visible|not enabled|not editable|not stable|outside of the viewport/.test(l)).at(-1);
  if (last === undefined) return undefined;
  if (last.includes('intercepts pointer events')) return 'covered';
  if (last.includes('not enabled')) return 'disabled';
  if (last.includes('not visible')) return 'hidden';
  if (last.includes('not editable')) return 'readonly';
  if (last.includes('not stable')) return 'moving';
  return 'offscreen';
}

const NETWORK: Record<string, [string, string]> = {
  ERR_NAME_NOT_RESOLVED: ['no such host', 'check the spelling of the address'],
  ERR_CONNECTION_REFUSED: ['nothing answers there (connection refused)', 'is the server running, and on that port?'],
  ERR_CONNECTION_RESET: ['the server cut the connection', 'try again'],
  ERR_CONNECTION_CLOSED: ['the server cut the connection', 'try again'],
  ERR_CONNECTION_TIMED_OUT: ['the server does not answer', 'try again later'],
  ERR_ADDRESS_UNREACHABLE: ['the address is unreachable', 'check the network'],
  ERR_INTERNET_DISCONNECTED: ['no network', 'check the connection'],
  ERR_EMPTY_RESPONSE: ['the server closed without answering', 'try again; http:// instead of https:// if it is a local server'],
  ERR_SSL_PROTOCOL_ERROR: ['the server does not speak https on that port', 'try the address with http://'],
  ERR_CERT_AUTHORITY_INVALID: ['the certificate is not trusted', 'rastro view shows the browser warning page'],
  ERR_CERT_COMMON_NAME_INVALID: ['the certificate is for another host', 'rastro view shows the browser warning page'],
  ERR_CERT_DATE_INVALID: ['the certificate has expired', 'rastro view shows the browser warning page'],
  ERR_TOO_MANY_REDIRECTS: ['the site redirects in a loop', 'it may need a login or a cookie'],
  ERR_BLOCKED_BY_CLIENT: ['blocked by the write guard', 'reopen with --allow-write <host>'],
  ERR_FILE_NOT_FOUND: ['no such file', 'check the path'],
};

/** Turns whatever an action threw into a `RastroError` of one line. */
export function explainActionError(err: unknown, action: FailedAction): RastroError {
  if (err instanceof RastroError) return err;
  const message = strip(err instanceof Error ? err.message : String(err));
  const [head = ''] = message.split(/\n*Call log:\n/);
  const log = message.slice(head.length);
  const it = action.target ?? 'the element';

  const net = /net::(ERR_[A-Z_]+)/.exec(head)?.[1];
  if (net !== undefined) {
    const where = /at (\S+)/.exec(head.slice(head.indexOf(net)))?.[1];
    const [why, hint] = NETWORK[net] ?? [net, undefined];
    return new RastroError(`${why}${where === undefined ? '' : `: ${quote(where, 160).slice(1, -1)}`}`, hint);
  }
  if (/Cannot navigate to invalid URL|invalid URL/i.test(head)) return new RastroError('not a valid address', 'write it whole: https://example.com/page');
  if (/Unknown key: /.test(head)) {
    return new RastroError(`unknown key ${quote(/Unknown key: "([^"]*)"/.exec(head)?.[1] ?? action.value)}`, 'Enter, Escape, Tab, Space, Backspace, Delete, ArrowDown, PageDown, End, F5, a, Control+k, Shift+Tab…');
  }

  switch (blockerOf(err)) {
    case 'covered': {
      const markup = [...log.matchAll(/(<[a-z][\s\S]*?) (?:from .+? subtree )?intercepts pointer events/gi)].at(-1)?.[1]?.trim() ?? '';
      const alternative = action.kind === 'click' && action.target !== undefined && !action.target.startsWith('--') ? `, or try rastro press ${action.target} Enter` : '';
      return new RastroError(`${it} is covered by ${describeMarkup(markup)}`, `close what covers it (rastro view)${alternative}`);
    }
    case 'disabled':
      return new RastroError(`${it} is disabled`, 'something else has to be filled in or accepted first: rastro view, rastro read');
    case 'hidden':
      return new RastroError(`${it} is not visible`, 'open what contains it first, then rastro view');
    case 'readonly':
      return new RastroError(`${it} is read-only`, 'click it and choose in what opens');
    case 'moving':
      return new RastroError(`${it} never stops moving`, 'try rastro press <ref> Enter');
    case 'offscreen':
      return new RastroError(`${it} is outside the page area`, `rastro scroll ${action.target ?? '<ref>'}, then again`);
    default:
      break;
  }

  if (/Element is not attached|element was detached|Element is not connected/.test(message)) {
    return new RastroError(`${it} was replaced by the page meanwhile`, 'run rastro view');
  }
  if (/Target page, context or browser has been closed|Target closed/.test(head)) return new RastroError('the tab closed during the action', 'rastro tabs');
  if (/Timeout \d+ms exceeded/.test(head)) {
    const ms = /Timeout (\d+)ms/.exec(head)![1]!;
    return new RastroError(`timed out after ${String(Math.round(Number(ms) / 100) / 10)}s`, wasPerformed(err) ? 'it may have gone through: check with rastro view before repeating' : 'rastro view');
  }
  // First line only: the rest is Playwright talking to whoever writes tests.
  const line = head.split('\n')[0]!.replace(/^(?:locator|page|frame|elementHandle|keyboard)\.\w+: (?:Error: )?/, '').trim();
  return new RastroError(quote(line, 200).slice(1, -1) || 'the action failed');
}

/** Playwright's message plus the one line of its call log that explains it.
 * The log repeats the typed value (`fill("…")`) and quotes page markup, so
 * it is never passed on whole; what it says about the page goes in «». */
export function playwrightError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  // eslint-disable-next-line no-control-regex
  const [head = '', log = ''] = message.replace(/\u001b\[[0-9;]*m/g, '').split(/\n*Call log:\n/);
  const why = log.split('\n').map((l) => l.replace(/^[\s-]+/, '')).filter((l) => /intercepts pointer events|not visible|not enabled|not editable|not stable|outside of the viewport|detached/.test(l)).at(-1);
  return why ? `${head.trim()} · ${quote(why, 160)}` : head.trim();
}
