// What a session may do, and every way that changes: at `open`, with `allow`,
// for the length of a routine, or one write at a time with `approve`. Each
// change leaves an event in the trace, so what an agent was allowed to do can
// be read back next to what it did.

import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { RpcResult } from '../core/types.ts';
import { RastroError } from '../core/types.ts';
import { describeAllowWrite } from '../core/profiles.ts';
import { toNavigableUrl } from '../core/target.ts';
import { quote, sanitize } from '../format/text.ts';
import { assertWithin, clipWrites, dirsBeyond, type Asked, type Policy } from '../security/policy.ts';
import { maskBody } from '../security/redact.ts';
import { beyond } from '../security/rules.ts';
import type { EngineCore } from './engine.ts';
import type { HeldWrite } from './held.ts';
import { mayOpenFile, type Permissions, type Session } from './session.ts';

export interface AskedPermissions extends Asked {
  approveWrites?: boolean;
  /** Rastro's own guess (the host a flow opens), not something anybody asked
   * for: trimmed to the policy instead of refused. */
  implied?: boolean;
}

/** The permissions a new browser starts with. */
export function initialPermissions(policy: Policy, asked: AskedPermissions, saved: string[] | undefined): Partial<Permissions> {
  const out: Partial<Permissions> = { approveWrites: asked.approveWrites === true || policy.approveWrites };
  if (asked.implied) {
    out.allowWrite = clipWrites(policy, asked.allowWrite ?? []);
    return out;
  }
  assertWithin(policy, asked);
  out.allowWrite = asked.allowWrite ?? clipWrites(policy, saved ?? []);
  if (asked.allowUpload !== undefined) out.allowUpload = asked.allowUpload;
  if (asked.allowFiles !== undefined) out.allowFiles = asked.allowFiles;
  if (asked.allowHosts !== undefined) out.allowHosts = asked.allowHosts;
  return out;
}

const WIDEN: { key: keyof Asked; flag: string; what: string }[] = [
  { key: 'allowWrite', flag: '--write', what: 'writes to' },
  { key: 'allowUpload', flag: '--upload', what: 'uploads from' },
  { key: 'allowFiles', flag: '--file', what: 'files in' },
  { key: 'allowHosts', flag: '--host', what: 'pages reaching' },
];

/**
 * `open` on a running session may tighten what it allows, never loosen it: a
 * permission hidden in an innocent-looking `open` is one nobody notices giving.
 */
export function narrowPermissions(session: Session, asked: AskedPermissions): Partial<Permissions> {
  assertWithin(session.policy, asked);
  const now = session.permissions();
  const wider: { key: keyof Asked; flag: string; what: string; extra: string[] }[] = [];
  for (const w of WIDEN) {
    const want = asked[w.key];
    if (want === undefined) continue;
    const have = now[w.key];
    const extra = w.key === 'allowWrite' || w.key === 'allowHosts' ? beyond(want, have) : dirsBeyond(want, have);
    if (extra.length > 0) wider.push({ ...w, extra });
  }
  if (wider.length > 0) {
    throw new RastroError(
      `this session does not allow ${wider.map((w) => `${w.what} ${w.extra.join(', ')}`).join(' or ')}; open cannot widen a running session`,
      `if the person agrees: rastro allow ${wider.map((w) => `${w.flag} ${w.extra.map(shellWord).join(',')}`).join(' ')}`,
    );
  }
  const out: Partial<Permissions> = {};
  for (const { key } of WIDEN) if (asked[key] !== undefined) out[key] = asked[key];
  if (asked.approveWrites !== undefined) out.approveWrites = asked.approveWrites || session.policy.approveWrites;
  return out;
}

/**
 * The address to load, or why not. A page is a web page: a local file is the
 * person's disk, and the browser's own addresses (`chrome:`, `view-source:`,
 * `javascript:`) are ways around the other limits. `allowWith` is the command
 * that would allow the file, missing only its directory.
 */
export function navigableUrl(target: string, allowFiles: string[], policy: Policy, allowWith: string): string {
  const url = toNavigableUrl(target);
  if (/^(?:https?:|data:|about:blank\b)/i.test(url)) return url;
  if (!/^file:/i.test(url)) throw new RastroError(`cannot open ${sanitize(url, 80)}: only http and https pages`);
  if (mayOpenFile(url, allowFiles, policy)) return url;
  if (!URL.canParse(url) || new URL(url).host !== '') throw new RastroError(`cannot open ${sanitize(url, 80)}: not a local file`);
  throw new RastroError('this session may not open local files', `if the person agrees: ${allowWith} ${shellWord(dirname(fileURLToPath(url)))}`);
}

function shellWord(text: string): string {
  return /^[\w./:@-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;
}

export function describePermissions(p: Permissions): string {
  const parts = [describeAllowWrite(p.allowWrite)];
  if (p.approveWrites) parts.push('other writes wait for approval');
  if (p.allowHosts !== undefined) parts.push(`pages may only reach ${p.allowHosts.join(', ') || 'nothing'}`);
  if (p.allowUpload.length > 0) parts.push(`uploads from ${p.allowUpload.join(', ')}`);
  if (p.allowFiles.length > 0) parts.push(`local files in ${p.allowFiles.join(', ')}`);
  return parts.join(' · ');
}

/** Changes the live session's permissions and says so in the trace. `by` is what asked: `open`, `allow`, `routine publish`… */
export function setPermissions(core: EngineCore, next: Partial<Permissions>, by: string): void {
  const session = core.requireSession();
  const before = describePermissions(session.permissions());
  session.applyOptions(next);
  const after = describePermissions(session.permissions());
  if (after !== before) notePermissions(core, by, after);
}

export function notePermissions(core: EngineCore, by: string, now: string): void {
  core.store.addEvent({ t: core.now(), type: 'permissions', actionId: null, bucket: null, tabId: core.session?.activeTabId ?? '', requestId: null, data: { by, now } });
}

const list = z.array(z.string()).optional();
const AllowSchema = z.object({ write: list, upload: list, file: list, host: list });

/** `rastro allow`: the one verb that widens a running session. */
export function allow(core: EngineCore, rawParams: Record<string, unknown>): RpcResult {
  const params = AllowSchema.parse(rawParams);
  const session = core.requireSession();
  const asked: Asked = { allowWrite: params.write, allowUpload: params.upload, allowFiles: params.file, allowHosts: params.host };
  assertWithin(session.policy, asked);
  const now = session.permissions();
  const next: Partial<Permissions> = {};
  if (params.write) next.allowWrite = [...new Set([...now.allowWrite, ...params.write])];
  if (params.upload) next.allowUpload = [...new Set([...now.allowUpload, ...params.upload])];
  if (params.file) next.allowFiles = [...new Set([...now.allowFiles, ...params.file])];
  // With no list pages already reach everything: adding a host to it would take the rest away.
  if (params.host && now.allowHosts !== undefined) next.allowHosts = [...new Set([...now.allowHosts, ...params.host])];
  setPermissions(core, next, 'allow');
  const permissions = session.permissions();
  return { text: describePermissions(permissions), data: permissions };
}

/** One held write on one line, with nothing in it the page can use to look like more. */
export function describeHeld(core: EngineCore, w: HeldWrite): string {
  const url = new URL(w.url);
  const body = w.body === undefined ? '' : ` ${quote(core.secrets.mask(maskBody(w.body, w.contentType, false)), 160)}`;
  return `${w.id} ${sanitize(w.method, 20)} ${sanitize(`${url.host}${url.pathname}${url.search}`, 160)}${body}`;
}

const ApproveSchema = z.object({ id: z.string().optional(), deny: z.boolean().optional() });

/** How long an approved write may take to answer before the command returns without it. */
const ANSWER_MS = 10_000;

/** `rastro approve w1`: lets one held write go, that one and no other. */
export async function approve(core: EngineCore, rawParams: Record<string, unknown>): Promise<RpcResult> {
  const params = ApproveSchema.parse(rawParams);
  const { held } = core.requireSession();
  if (params.id === undefined) {
    const waiting = held.list();
    return { text: waiting.length === 0 ? 'no writes waiting' : waiting.map((w) => describeHeld(core, w)).join('\n'), data: waiting.map((w) => describeHeld(core, w)) };
  }
  const id = params.id;
  const write = held.get(id);
  const what = describeHeld(core, write);
  return core.runAction({
    kind: params.deny ? 'deny' : 'approve',
    source: 'human',
    targetName: `${write.method} ${write.url}`,
    perform: async (_page, ctx) => {
      const settled = await held.settle(id, params.deny !== true);
      if (params.deny) {
        ctx.note = `denied ${what}`;
        return;
      }
      if (settled.gone) throw new RastroError(`the page that asked for ${id} is gone; nothing was sent`);
      const status = settled.status ?? (write.networkId === undefined ? undefined : await answerOf(core, write.networkId));
      ctx.note = `sent ${what} → ${status ?? 'no answer yet'}`;
    },
  });
}

async function answerOf(core: EngineCore, networkId: string): Promise<string | undefined> {
  for (const deadline = Date.now() + ANSWER_MS; Date.now() < deadline; await new Promise((r) => setTimeout(r, 30))) {
    const req = core.store.getRequestByCdpId(networkId);
    if (req?.status !== undefined) return String(req.status);
    if (req?.failed !== undefined) return `failed (${req.failed})`;
  }
  return undefined;
}
