// Shared contracts. Every module depends on these shapes; change them only
// together with every consumer.

export type EventBucket = 'attributed' | 'background' | 'unattributed';

export type EventType =
  | 'action_start'
  | 'action_end'
  | 'request'
  | 'response'
  | 'request_failed'
  | 'redirect'
  | 'ws_open'
  | 'ws_close'
  | 'ws_frames'
  | 'ws_sent'
  | 'write_sent'
  | 'navigation'
  | 'console'
  | 'exception'
  | 'dialog'
  | 'download'
  | 'download_start'
  | 'tab_open'
  | 'tab_close'
  | 'cookie_diff'
  | 'storage_diff'
  | 'dom_delta'
  | 'blocked_write'
  | 'blocked_request'
  | 'held_write'
  | 'permissions'
  | 'blocked_state'
  | 'crash';

export interface TraceEvent {
  id: number;
  /** Milliseconds since session start (monotonic). */
  t: number;
  type: EventType;
  actionId: number | null;
  bucket: EventBucket | null;
  tabId: string;
  /** Request id ('r12') when the event concerns a request. */
  requestId: string | null;
  data: Record<string, unknown>;
}

export type NewTraceEvent = Omit<TraceEvent, 'id'>;

export type InitiatorType = 'parser' | 'script' | 'preload' | 'redirect' | 'other' | 'signedExchange' | 'preflight';

export interface Initiator {
  type: InitiatorType;
  url?: string;
  line?: number;
  /** True when any frame or async parent in the CDP stack is a setInterval. */
  stackHasInterval: boolean;
  /** The async chain passes twice through the same code: a loop that schedules itself. */
  selfScheduling?: boolean;
  /** Request id ('rN') of the request that initiated this one, if known. */
  parentRequestId?: string;
}

/** `worker`: seen leaving the browser from a target the recorder is not
 * attached to (a worker, a service worker), so its answer is unknown. */
export type RequestOrigin = 'page' | 'worker' | 'other';

export interface RequestTiming {
  startMs: number;
  responseMs?: number;
  endMs?: number;
}

export interface RequestRecord {
  /** Public id: 'r' + sequence. */
  id: string;
  cdpId: string;
  tabId: string;
  /** ms since session start when the request was sent. */
  t: number;
  method: string;
  url: string;
  /** CDP resource type lowercased: document, xhr, fetch, script, image, ping, websocket, eventsource, other... */
  resourceType: string;
  status?: number;
  statusText?: string;
  failed?: string;
  initiator: Initiator;
  requestHeaders: Record<string, string>;
  responseHeaders?: Record<string, string>;
  postData?: string;
  bodyHash?: string;
  bodySize?: number;
  /** Why there is no stored body, when there should be one. */
  bodyMissing?: string;
  /** Its session was closed: what was a credential is `•••` here, for good. */
  sealed?: boolean;
  mimeType?: string;
  /** What the browser negotiated, as CDP spells it: `http/1.1`, `h2`, `h3`. */
  protocol?: string;
  timing: RequestTiming;
  origin: RequestOrigin;
  /** Public id of the request this one was redirected from. */
  redirectedFrom?: string;
  isNavigation: boolean;
  actionId: number | null;
  bucket: EventBucket | null;
}

export interface LocatorBundle {
  role?: string;
  name?: string;
  text?: string;
  testId?: string;
  id?: string;
  label?: string;
  placeholder?: string;
  css?: string;
  tag?: string;
  inputType?: string;
  /** Text of the list item or table row around it, when several elements go by the same name. */
  row?: string;
  /** Frame URL when the element lives in a child frame. */
  frame?: string;
}

export type ActionSource = 'agent' | 'human' | 'flow' | 'flood';

export type ActionKind =
  | 'open'
  | 'goto'
  | 'back'
  | 'forward'
  | 'reload'
  | 'click'
  | 'dblclick'
  | 'fill'
  | 'type'
  | 'press'
  | 'select'
  | 'check'
  | 'uncheck'
  | 'hover'
  | 'scroll'
  | 'upload'
  | 'drag'
  | 'submit'
  /** A tool the page declares (WebMCP). */
  | 'tool'
  | 'replay'
  | 'approve'
  | 'deny';

export interface CookieDiff {
  added: number;
  changed: number;
  removed: number;
}

/** A write an action sent, with what is known of its answer. */
export interface SentWrite {
  /** Id of its request in the trace. */
  id: string;
  method: string;
  url: string;
  status?: number;
  failed?: boolean;
}

export interface EffectSummary {
  navigatedTo?: string;
  requests: number;
  failed: { status: number | 'failed'; count: number }[];
  cookies: CookieDiff;
  newElements: number;
  consoleErrors: number;
  dialogs: string[];
  tabsOpened: string[];
  downloads: string[];
  /** The same files as printed: where each one was saved, and its size. */
  downloadFiles?: string[];
  /** Downloads that had not ended when the action did. */
  downloading?: string[];
  blockedWrites: string[];
  /** Hosts of requests of any kind to places pages may not reach. */
  blockedRequests?: string[];
  /** Writes waiting for `rastro approve`, one description each. */
  heldWrites?: string[];
  /** Hosts a WebSocket message went out to, one entry per message. */
  wsSent?: string[];
  /** Hosts of writes the guard let out from somewhere the recorder does not
   * watch: another site's iframe, a worker, a page that was leaving. */
  otherWrites?: string[];
  /** Writes the recorder watched leave; `otherWrites` has the rest. */
  writes?: SentWrite[];
  /** `+name`, `~name`, `-name` of local and session storage keys. */
  storage?: string[];
  tabsClosed?: string[];
  /** Hosts the page opened a WebSocket to. */
  wsOpened?: string[];
  /** Only the fragment of the URL changed; this is the new one. */
  hash?: string;
  /** Text that appeared and text that went away, most important first. */
  says?: string[];
  gone?: string[];
  /** The interactive elements that appeared, when few enough to name. */
  appeared?: { ref: string; role: string; name: string }[];
  removedElements?: number;
  states?: { ref: string; role: string; name: string; state: string; text?: string }[];
  /** The DOM changed. Said only when nothing above explains it. */
  dom?: { added: number; removed: number; attributes: number };
  /** The page's process died. */
  crashed?: boolean;
  /** Why the page could not be compared after the action. */
  unread?: string;
  blocked?: string;
  /** Set when the quiet window hit maxWindowMs before the page settled. */
  windowCutMs?: number;
  hiddenBackground: number;
  hiddenUnattributed: number;
}

export interface ActionRecord {
  id: number;
  source: ActionSource;
  kind: ActionKind;
  tabId: string;
  ref?: string;
  target?: LocatorBundle;
  /** Accessible name or text of the target, as seen by the user. */
  targetName?: string;
  /** Stored masked when secret is true. */
  value?: string;
  /** The stored secret that was typed (`secret:<name>` without the prefix). */
  vault?: string;
  /** Several options of a multiple select, or several files. */
  values?: string[];
  /** Drop target of a `drag`. */
  to?: LocatorBundle;
  button?: 'left' | 'right' | 'middle';
  modifiers?: ('Alt' | 'Control' | 'Meta' | 'Shift')[];
  /** `scroll`: until this text was on the page. */
  until?: string;
  /** How the question it opened (confirm, prompt, leave page) was answered. */
  dialog?: { action: 'accept' | 'dismiss'; text?: string };
  secret: boolean;
  t0: number;
  t1?: number;
  urlBefore: string;
  urlAfter?: string;
  summary?: EffectSummary;
  error?: string;
  /** Snapshot ids (see SnapshotRecord). */
  snapshotBefore?: number;
  snapshotAfter?: number;
}

/** Node of Playwright's ariaSnapshotJSON({ mode: 'ai' }) output. */
export interface AriaNode {
  role: string;
  name?: string;
  ref?: string;
  url?: string;
  text?: string;
  level?: number;
  checked?: boolean | 'mixed';
  disabled?: boolean;
  expanded?: boolean;
  selected?: boolean;
  pressed?: boolean | 'mixed';
  active?: boolean;
  cursor?: string;
  children?: AriaNode[];
  [key: string]: unknown;
}

export interface SnapshotRecord {
  id: number;
  t: number;
  tabId: string;
  url: string;
  title: string;
  tree: AriaNode[];
}

export interface SessionRecord {
  name: string;
  startedAt: string;
  mode: 'agent' | 'human';
  chromiumVersion?: string;
}

export interface CookieRecord {
  name: string;
  value: string;
  domain: string;
  path: string;
  httpOnly: boolean;
  secure: boolean;
  expires: number;
}

/** What every RPC method returns. `text` is what the CLI prints. */
export interface RpcResult {
  text: string;
  data: unknown;
  /** Files written by the call (exports, full bodies, large outputs). */
  files?: string[];
}

/** What the daemon tells the engine about the call it is about to make. */
export interface CallContext {
  /** Aborted when the client that asked goes away. */
  signal: AbortSignal;
  /** Per-call limit for actions and navigations (`--timeout-ms`). */
  timeoutMs?: number;
}

export interface RpcRequest {
  id: number;
  method: string;
  params: Record<string, unknown>;
  timeoutMs?: number;
}

/** `version` is the daemon's own; one that predates the field leaves it out. */
export type RpcResponse =
  | { id: number; ok: true; result: RpcResult; version?: string }
  | { id: number; ok: false; error: { message: string; hint?: string; kind?: ErrorKind }; version?: string };

/** What went wrong, for a caller that decides by program: take another look
 * (`stale_ref`), wait (`timeout`), ask the person (`blocked`), fix the call
 * (`usage`). Everything else is `runtime`. */
export type ErrorKind = 'usage' | 'stale_ref' | 'timeout' | 'blocked' | 'runtime';

export class RastroError extends Error {
  readonly hint: string | undefined;
  readonly kind: ErrorKind | undefined;
  constructor(message: string, hint?: string, kind?: ErrorKind) {
    super(message);
    this.name = 'RastroError';
    this.hint = hint;
    this.kind = kind;
  }
}

/** The kind of any error: the one it carries, or the one its message gives away
 * (Playwright and the socket client only have a message). */
export function errorKind(err: unknown): ErrorKind {
  if (err instanceof RastroError && err.kind !== undefined) return err.kind;
  const message = err instanceof Error ? err.message : String(err);
  if (/\bref \S+ not found\b/.test(message)) return 'stale_ref';
  if (/^timed out|\btimeout \d+ms exceeded\b/i.test(message)) return 'timeout';
  if (/^blocked\b|\bcaptcha\b/i.test(message)) return 'blocked';
  return 'runtime';
}

export interface OpenParams {
  url?: string;
  headed?: boolean;
  allowWrite?: string[];
  /** Absolute directories `upload` may read from, besides the session uploads dir. */
  allowUpload?: string[];
  allowHosts?: string[];
  allowFiles?: string[];
  approveWrites?: boolean;
  dialogs?: 'accept' | 'dismiss';
  pwTrace?: boolean;
  quietMs?: number;
  maxWindowMs?: number;
  timeoutMs?: number;
}

export interface ViewParams {
  region?: string;
  all?: boolean;
  urls?: boolean;
  find?: string;
  /** First item to list of a region asked for by name, counted from 1. */
  from?: number;
}

export type RpcMethod =
  | 'open'
  | 'goto'
  | 'back'
  | 'forward'
  | 'reload'
  | 'view'
  | 'act'
  | 'fillForm'
  | 'steps'
  | 'wait'
  | 'dialog'
  | 'detail'
  | 'history'
  | 'effects'
  | 'trace'
  | 'request'
  | 'snapshot'
  | 'screenshot'
  | 'console'
  | 'cookies'
  | 'storage'
  | 'tabs'
  | 'eval'
  | 'replay'
  | 'allow'
  | 'approve'
  | 'export'
  | 'recordStart'
  | 'recordStop'
  | 'flowSave'
  | 'flowRun'
  | 'flowCheck'
  | 'routineRun'
  | 'flowLink'
  | 'read'
  | 'viewport'
  | 'flowExport'
  | 'flowImport'
  | 'floodStep'
  | 'floodExport'
  | 'floodImport'
  | 'pageTool'
  | 'downloads'
  | 'report'
  | 'stateExport'
  | 'stateImport'
  | 'status'
  | 'close';

export type Engine = {
  [M in RpcMethod]: (params: Record<string, unknown>) => Promise<RpcResult>;
};
