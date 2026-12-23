// MCP server: exposes the daemon's RPC methods as tools over stdio (or
// Streamable HTTP, see http.ts), for agents that speak MCP instead of the CLI.

import { extname, basename, join } from 'node:path';
import { watch, type FSWatcher } from 'node:fs';
import { z } from 'zod';
import { McpServer, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { isLoopback, resolveToken, startHttpServer } from './http.ts';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { call } from '../daemon/client.ts';
import { writePrivateFile } from '../core/files.ts';
import { RastroError } from '../core/types.ts';
import { toNavigableUrl } from '../core/target.ts';
import { VERSION } from '../version.ts';
import type { RpcMethod, RpcResult } from '../core/types.ts';
import { ensurePrivateDir, routineDirs, routinesStateDir, sessionPaths } from '../core/paths.ts';
import { discoverProfiles, formatProfiles, loadBinding } from '../core/profiles.ts';
import type { FlowParam, ToolManifest } from '../flow/format.ts';
import { describeLink, loadRoutines, type Routine, type RoutineCatalog } from '../routines/registry.ts';
import { dispatchRoutine, type EngineChoice } from '../routines/dispatch.ts';
import { assertOpenAllowed, checkLimits, limitsInForce, type McpLimits, type OpenRequest } from './limits.ts';
import { assertWithin } from '../security/policy.ts';
import { writeHosts } from '../routines/trust.ts';
import { isCallerParam, isRequired, validateRoutineParams } from '../routines/params.ts';
import { claimFloodName, defaultFloodName, detachFlood, floodStatus, listFloods, showFlood, stopFlood } from '../flood/commands.ts';
import { readMap } from '../flood/coordinator.ts';
import { floodDir } from '../core/paths.ts';

type CallFn = (
  session: string,
  method: RpcMethod,
  params: Record<string, unknown>,
  opts?: { timeoutMs?: number; signal?: AbortSignal },
) => Promise<RpcResult>;

/** `tools`: the two stable routine tools plus one per verified routine.
 * `catalog`: only the stable two. `off`: none. */
export type RoutineExposure = 'tools' | 'catalog' | 'off';

export interface McpServerOptions {
  routines?: RoutineExposure;
  /** Expose nothing but the routine tools: an agent that may only run vetted routines. */
  routinesOnly?: boolean;
  /** How far this client may go, from the flags that started the server. */
  limits?: McpLimits;
  /** Routine directories; `routineDirs()` by default. */
  dirs?: string[];
}

const MAX_INLINE_BYTES = 4096;

const ACT_KINDS = ['click', 'dblclick', 'fill', 'type', 'press', 'select', 'check', 'uncheck', 'hover', 'scroll', 'upload'] as const;
const NAVIGATE_TO = ['goto', 'back', 'forward', 'reload'] as const;
const EXPORT_FORMATS = ['har', 'perfetto', 'pw-trace'] as const;

const sessionField = z.string().optional().describe('Session to target (defaults to the server session or "default").');

const urlField = z.string().describe('URL, bare host (localhost:3000 opens over http), or path to a local file.');
const viewportField = z.string().describe('WIDTHxHEIGHT (e.g. 390x844), mobile, tablet, or desktop to reset.');

function resolveSession(input: { session?: string }, defaultSession: string): string {
  return input.session ?? defaultSession;
}

// S10 (CWE-697): an empty string in an allowlist array matches unintended
// hosts/paths downstream (the engine's own guard rejects it, but the MCP
// tool should never forward one in the first place).
function dropEmpty(values: string[] | undefined): string[] | undefined {
  if (values === undefined) return undefined;
  return values.filter((v) => v.length > 0);
}

function mimeTypeFor(path: string): string {
  switch (extname(path).toLowerCase()) {
    case '.har':
    case '.json':
      return 'application/json';
    case '.png':
      return 'image/png';
    case '.txt':
      return 'text/plain';
    case '.zip':
      return 'application/zip';
    default:
      return 'application/octet-stream';
  }
}

function resourceLink(path: string): { type: 'resource_link'; uri: string; name: string; mimeType: string } {
  return { type: 'resource_link', uri: `file://${path}`, name: basename(path), mimeType: mimeTypeFor(path) };
}

/** Writes `text` under the session's out dir (mode 0600) and returns the path. */
function spillToFile(session: string, tool: string, text: string): string {
  const paths = sessionPaths(session);
  ensurePrivateDir(paths.out);
  const fileName = `${tool}-${new Date().toISOString().replace(/:/g, '-')}.txt`;
  const filePath = join(paths.out, fileName);
  writePrivateFile(filePath, text, { replace: true });
  return filePath;
}

/** Builds the tool result content: text (truncated to a file past 4 KB) plus resource_links for `result.files`. */
function buildContent(session: string, tool: string, result: RpcResult): CallToolResult['content'] {
  const content: CallToolResult['content'] = [];
  const bytes = Buffer.byteLength(result.text, 'utf8');
  if (bytes <= MAX_INLINE_BYTES) {
    content.push({ type: 'text', text: result.text });
  } else {
    const lines = result.text.split('\n');
    const filePath = spillToFile(session, tool, result.text);
    const preview = lines.slice(0, 20).join('\n');
    content.push({ type: 'text', text: `${preview}\n... output truncated, full text written to ${filePath} (${lines.length} lines)` });
    content.push(resourceLink(filePath));
  }
  for (const file of result.files ?? []) {
    content.push(resourceLink(file));
  }
  return content;
}

function errorResult(err: unknown): CallToolResult {
  if (err instanceof RastroError) {
    const text = err.hint === undefined ? `error: ${err.message}` : `error: ${err.message}\nhint: ${err.hint}`;
    return { content: [{ type: 'text', text }], isError: true };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: 'text', text: `error: ${message}` }], isError: true };
}

/**
 * What every connected agent reads in its system prompt, whether or not it
 * ever loads the skill: the one habit that matters is checking for a routine
 * before browsing, and never rerunning one that already wrote something.
 */
export function serverInstructions(exposure: RoutineExposure, routinesOnly: boolean): string {
  const routines =
    'Saved routines do whole site tasks (publish a file, create an assignment...) from typed params. ' +
    'Before browsing a site, call rastro_routines; if one covers the task, run it (its own tool, or rastro_routine_run) instead of navigating. ' +
    'Some replay over plain HTTP without a browser. ' +
    'Read its result: "retry is safe" means nothing was written; "a write was sent: do NOT retry" or "still running" means check the site or rastro_history before any new attempt.';
  const browser =
    'For anything no routine covers: rastro_open (with allowWrite for hosts that must receive writes), rastro_view to act, rastro_read for the text a page says (view lists only what can be acted on), rastro_act; ' +
    'each action returns a one-line effect summary, and rastro_effects / rastro_trace / rastro_request dig into what it caused. ' +
    "To use the user's own browser profile (their logins), rastro_open with a profile from rastro_profiles; that browser must be closed first, so ask the user to close it and never close it yourself. " +
    'To learn a whole site (every screen, button and the API calls behind them) rather than one task, rastro_flood_start maps it by script; then read rastro_flood_map and dig in where it matters.';
  if (exposure === 'off') return browser;
  if (routinesOnly) return `${routines} This server exposes routines only.`;
  return `${routines} ${browser}`;
}

const controllers = new WeakMap<McpServer, RoutineTools>();

/** The routine-tool controller of a server built by `createMcpServer`, if any. */
export function routineToolsOf(server: McpServer): RoutineTools | undefined {
  return controllers.get(server);
}

export function createMcpServer(
  callFn: CallFn = call,
  defaultSession = process.env.RASTRO_SESSION ?? 'default',
  opts: McpServerOptions = {},
): McpServer {
  const exposure: RoutineExposure = opts.routinesOnly && opts.routines === 'off' ? 'catalog' : (opts.routines ?? 'tools');
  const limits = opts.limits ?? {};
  const server = new McpServer({ name: 'rastro', version: VERSION }, { instructions: serverInstructions(exposure, opts.routinesOnly === true) });
  if (exposure !== 'off') {
    controllers.set(server, new RoutineTools(server, callFn, defaultSession, exposure, opts));
  }
  if (opts.routinesOnly) return server;

  function register(
    name: string,
    description: string,
    shape: Record<string, z.ZodTypeAny>,
    toDispatch: (args: Record<string, unknown>) => { method: RpcMethod; params: Record<string, unknown> },
  ): void {
    server.registerTool(name, { description, inputSchema: { ...shape, session: sessionField } }, async (args, extra) => {
      const session = resolveSession(args as { session?: string }, defaultSession);
      try {
        const { method, params } = toDispatch(args as Record<string, unknown>);
        if (method === 'open') assertOpenAllowed(limits, session, params as OpenRequest);
        const result = await callFn(session, method, params, { signal: extra.signal });
        return { content: buildContent(session, name, result) };
      } catch (err) {
        return errorResult(err);
      }
    });
  }

  register(
    'rastro_open',
    "Opens the browser session, optionally at a URL. profile borrows the user's browser profile, which must be closed first: ask the user.",
    {
      url: urlField.optional(),
      allowWrite: z.array(z.string()).optional(),
      allowUpload: z.array(z.string()).optional(),
      allowFiles: z.array(z.string()).optional().describe('Directories whose files may be opened as pages.'),
      headed: z.boolean().optional(),
      profile: z
        .string()
        .optional()
        .describe(
          'browser[:profile] from rastro_profiles (e.g. "brave-origin:Default"), or "rastro" for the session\'s own profile. ' +
            'Sticks to the session and only takes effect when it is not running. If that browser is open the call fails: ' +
            'ask the user to close it completely, never close it yourself.',
        ),
      viewport: viewportField.optional(),
      mobile: z.boolean().optional().describe('Emulate a phone: mobile flag, touch and a mobile user agent.'),
    },
    (a) => ({
      method: 'open',
      params: {
        url: a.url === undefined ? undefined : toNavigableUrl(a.url as string, process.cwd()),
        allowWrite: dropEmpty(a.allowWrite as string[] | undefined),
        allowUpload: dropEmpty(a.allowUpload as string[] | undefined),
        allowFiles: dropEmpty(a.allowFiles as string[] | undefined),
        headed: a.headed,
        profile: a.profile,
        viewport: a.viewport,
        mobile: a.mobile,
      },
    }),
  );

  server.registerTool(
    'rastro_profiles',
    {
      description: 'Lists browser profiles on this machine a session can borrow, and which are IN USE: the user must close that browser before rastro_open.',
      inputSchema: { session: sessionField },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => {
      const session = resolveSession(args as { session?: string }, defaultSession);
      try {
        return { content: [{ type: 'text', text: formatProfiles(discoverProfiles(), loadBinding(sessionPaths(session)), session) }] };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  register(
    'rastro_view',
    'Views the current page as a minimal accessibility tree, optionally filtered.',
    { region: z.string().optional(), find: z.string().optional(), urls: z.boolean().optional() },
    (a) => ({ method: 'view', params: { region: a.region, find: a.find, urls: a.urls } }),
  );

  register(
    'rastro_read',
    'Reads the visible text view leaves out (a mail body, a paragraph): of main, a region, one ref, or lines around a word.',
    { region: z.string().optional(), ref: z.string().optional(), find: z.string().optional(), max: z.number().int().positive().optional() },
    (a) => ({ method: 'read', params: { region: a.region, ref: a.ref, find: a.find, max: a.max } }),
  );

  register(
    'rastro_act',
    'Performs an action (click, fill, type, etc.) on an element referenced by ref.',
    { ref: z.string(), kind: z.enum(ACT_KINDS), value: z.string().optional(), secret: z.boolean().optional(), from: z.string().optional().describe('For fill and type: secret:<name>, a value the person stored; it is typed without being shown to you.') },
    (a) => ({ method: 'act', params: { ref: a.ref, kind: a.kind, value: a.value, secret: a.secret, from: a.from } }),
  );

  register(
    'rastro_navigate',
    'Navigates the current tab: go to a URL, or go back, forward, or reload.',
    { to: z.enum(NAVIGATE_TO), url: urlField.optional() },
    (a) => ({ method: a.to as RpcMethod, params: { url: a.url === undefined ? undefined : toNavigableUrl(a.url as string, process.cwd()) } }),
  );

  register(
    'rastro_viewport',
    'Shows or changes the screen size every tab renders at, to see a site as a phone or tablet would. No args shows the current one.',
    {
      size: viewportField.optional(),
      mobile: z.boolean().optional().describe('Emulate a phone: mobile flag, touch and a mobile user agent.'),
      scale: z.number().positive().max(4).optional().describe('Device pixel ratio (default 1).'),
    },
    (a) => ({ method: 'viewport', params: { size: a.size, mobile: a.mobile, scale: a.scale } }),
  );

  register(
    'rastro_effects',
    'Summarizes the network and DOM effects caused by an action.',
    { action: z.number(), all: z.boolean().optional() },
    (a) => ({ method: 'effects', params: { action: a.action, all: a.all } }),
  );

  register(
    'rastro_trace',
    'Lists trace events, optionally scoped to an action, time, type, or background bucket.',
    {
      action: z.number().optional(),
      since: z.number().optional(),
      type: z.array(z.string()).optional(),
      bg: z.boolean().optional(),
      limit: z.number().optional(),
    },
    (a) => ({ method: 'trace', params: { action: a.action, since: a.since, type: a.type, bg: a.bg, limit: a.limit } }),
  );

  register(
    'rastro_request',
    'Shows details of a captured network request by id.',
    { id: z.string(), body: z.boolean().optional(), curl: z.boolean().optional() },
    (a) => ({ method: 'request', params: { id: a.id, body: a.body, curl: a.curl } }),
  );

  register(
    'rastro_history',
    'Lists recorded actions in the current session.',
    { limit: z.number().optional() },
    (a) => ({ method: 'history', params: { limit: a.limit } }),
  );

  register(
    'rastro_detail',
    'Shows full detail for an element referenced by ref.',
    { ref: z.string() },
    (a) => ({ method: 'detail', params: { ref: a.ref } }),
  );

  registerFloodTools(server, defaultSession);

  register(
    'rastro_export',
    'Exports the session trace as a HAR, Perfetto, or Playwright trace file.',
    { format: z.enum(EXPORT_FORMATS) },
    (a) => ({ method: 'export', params: { format: a.format } }),
  );

  return server;
}

// ---------------------------------------------------------------------------
// Flood tools: a scripted crawl runs detached; the agent reads its map.
// ---------------------------------------------------------------------------

function textResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] };
}

function floodArgs(a: Record<string, unknown>): string[] {
  const out: string[] = [];
  const num = (flag: string, v: unknown): void => {
    if (typeof v === 'number') out.push(flag, String(v));
  };
  num('--workers', a.workers);
  num('--budget', a.budget);
  num('--rate', a.rate);
  if (typeof a.time === 'string') out.push('--time', a.time);
  if (Array.isArray(a.skip) && a.skip.length > 0) out.push('--skip', a.skip.join(','));
  if (Array.isArray(a.include) && a.include.length > 0) out.push('--include', a.include.join(','));
  if (Array.isArray(a.hosts) && a.hosts.length > 0) out.push('--hosts', a.hosts.join(','));
  return out;
}

function registerFloodTools(server: McpServer, defaultSession: string): void {
  const limits = {
    workers: z.number().int().min(1).max(16).optional().describe('parallel browsers (default 2)'),
    budget: z.number().int().positive().optional().describe('elements to try at most (default 300)'),
    time: z.string().optional().describe('wall-time limit: 90s, 10m, 1h (default 10m)'),
    rate: z.number().positive().optional().describe('actions per second per host, all workers together (default 2)'),
    skip: z.array(z.string()).optional().describe('element names never to activate, besides the built-in logout/delete/pay denylist'),
    include: z.array(z.string()).optional().describe('denylisted names to activate anyway'),
    hosts: z.array(z.string()).optional().describe('other servers of the same site to enter too, with the session\'s cookies (default: only the start page\'s)'),
  };

  server.registerTool(
    'rastro_flood_start',
    {
      description:
        'Maps a whole site by script, in the background: every element of every screen and the calls it makes. Writes stay blocked. Then read rastro_flood_map.',
      inputSchema: {
        url: z.string(),
        name: z.string().optional().describe('flood name (default: from the host and first path segment)'),
        force: z.boolean().optional().describe('replace a map of the same name instead of refusing'),
        session: z
          .string()
          .optional()
          .describe(
            'session whose cookies the workers start with (log in there first). Logout/delete/pay are never clicked, robots.txt and rate limits hold, a CAPTCHA stops the host.',
          ),
        depth: z.number().int().min(0).optional().describe('levels below the start page (default 3)'),
        ...limits,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      const a = args as Record<string, unknown>;
      try {
        const url = String(a.url);
        const name = typeof a.name === 'string' ? a.name : defaultFloodName(url);
        const session = resolveSession(a as { session?: string }, defaultSession);
        const argv = ['-s', session, 'flood', url, '--name', name, ...floodArgs(a)];
        if (typeof a.depth === 'number') argv.push('--depth', String(a.depth));
        await claimFloodName(name, a.force === true);
        const { pid } = detachFlood(name, argv);
        return textResult(`flood ${name} started (pid ${String(pid)}). Check rastro_flood_status, then read rastro_flood_map name=${name}.`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'rastro_flood_resume',
    {
      description: 'Floods deeper from an existing map: all that was left unexplored, or only below one state (from "S12"). depth "+2" goes two levels further.',
      inputSchema: { name: z.string(), from: z.string().optional(), depth: z.string().optional(), ...limits },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) => {
      const a = args as Record<string, unknown>;
      try {
        const name = String(a.name);
        const previous = readMap(floodDir(name));
        const argv = ['-s', previous.seed.session, 'flood', 'resume', name, ...floodArgs(a)];
        if (typeof a.from === 'string') argv.push('--from', a.from);
        if (typeof a.depth === 'string') argv.push('--depth', a.depth);
        const { pid } = detachFlood(name, argv);
        return textResult(`flood ${name} resumed (pid ${String(pid)}).`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'rastro_flood_status',
    {
      description: 'Progress of a flood (or of all of them): running or finished, states, actions, endpoints, what is left.',
      inputSchema: { name: z.string().optional() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => {
      const a = args as { name?: string };
      try {
        if (a.name !== undefined) return textResult(floodStatus(a.name).text);
        const all = listFloods();
        return textResult(all.length === 0 ? 'no floods yet' : all.map((f) => f.text).join('\n'));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'rastro_flood_map',
    {
      description:
        'Reads a flood map: the overview within a token budget, or one state (S3) or endpoint (E7) with the worker session and request id to drill into.',
      inputSchema: {
        name: z.string(),
        id: z.string().optional().describe('S# or E#; pass the sample worker as `session` to rastro_request / rastro_effects'),
        budget: z.number().int().positive().optional().describe('tokens for the overview (default 4000)'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => {
      const a = args as { name: string; id?: string; budget?: number };
      try {
        return textResult(showFlood(a.name, a.id, a.budget).text);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'rastro_flood_stop',
    {
      description: 'Stops a running flood after the actions in flight; what was left stays unexplored, for rastro_flood_resume.',
      inputSchema: { name: z.string() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => {
      try {
        return textResult(stopFlood((args as { name: string }).name));
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

// ---------------------------------------------------------------------------
// Routine tools.
// ---------------------------------------------------------------------------

/** How long a routine may run before the client stops waiting. Long on
 * purpose: a timeout does not stop the daemon, and an agent that reads it as a
 * failure and retries duplicates whatever the routine writes. */
function routineTimeoutMs(): number {
  return Number(process.env.RASTRO_ROUTINE_TIMEOUT_MS) || 15 * 60_000;
}

const RELOAD_DEBOUNCE_MS = 250;

function paramSchema(def: FlowParam): z.ZodTypeAny {
  let schema: z.ZodTypeAny;
  if (def.enum) {
    schema = z.enum(def.enum as [string, ...string[]]);
  } else {
    switch (def.type ?? 'string') {
      case 'integer':
        schema = z.number().int();
        break;
      case 'number':
        schema = z.number();
        break;
      case 'boolean':
        schema = z.boolean();
        break;
      case 'url':
        schema = z.string().url();
        break;
      case 'path':
        schema = z.string().describe('absolute path');
        break;
      default:
        schema = z.string();
    }
  }
  const hints = [def.description, def.type === 'path' ? 'absolute path' : undefined, def.example !== undefined ? `e.g. ${String(def.example)}` : undefined]
    .filter((h): h is string => h !== undefined && h.length > 0);
  if (hints.length > 0) schema = schema.describe(hints.join('; '));
  return isRequired(def) ? schema : schema.optional();
}

/** The input shape of a routine's own tool. Keyring parameters are left out:
 * the agent can neither see nor override what the routine resolves itself. */
export function routineInputShape(routine: Routine): Record<string, z.ZodTypeAny> {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [name, def] of Object.entries(routine.flow.params ?? {})) {
    if (isCallerParam(def)) shape[name] = paramSchema(def);
  }
  return shape;
}

function annotationsFor(tool: ToolManifest): { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean } {
  // A client may run a read-only tool without asking, so the word in the file
  // is not enough: with no allowWrite the guard holds the routine to it.
  const reads = tool.effect === 'read' && (tool.allowWrite ?? []).length === 0;
  return {
    readOnlyHint: reads,
    destructiveHint: tool.effect === 'destructive',
    idempotentHint: reads,
    openWorldHint: true,
  };
}

function describeParam(name: string, def: FlowParam): string {
  const type = def.enum ? def.enum.join('|') : (def.type ?? 'string');
  return `${name}:${type}${isRequired(def) ? '' : '?'}`;
}

export function formatCatalog(catalog: RoutineCatalog): string {
  const lines: string[] = [];
  for (const r of catalog.routines) {
    const params = Object.entries(r.flow.params ?? {})
      .filter(([, def]) => isCallerParam(def))
      .map(([name, def]) => describeParam(name, def));
    const link = describeLink(r.link);
    lines.push(`${r.name} · ${r.tool.effect} · ${r.verified ? 'verified' : 'unverified'}${link ? ` · ${link}` : ''} — ${r.tool.description}`);
    if (params.length > 0) lines.push(`  params: ${params.join(', ')}`);
    for (const w of r.warnings) lines.push(`  warning: ${w}`);
  }
  if (catalog.routines.length === 0) lines.push('no routines (a flow becomes one with a tool: block)');
  if (catalog.untrusted.length > 0) lines.push(`not approved by a person yet: ${catalog.untrusted.join(', ')} (they can run: rastro routine trust <name>)`);
  for (const p of catalog.problems) lines.push(`problem: ${p.name} (${p.file}): ${p.error}`);
  for (const s of catalog.shadowed) lines.push(`shadowed: ${s.file} by ${s.by}`);
  return lines.join('\n');
}

function isTimeout(err: unknown): boolean {
  return err instanceof Error && !(err instanceof RastroError) && /^timed out waiting for/.test(err.message);
}

/**
 * Owns the routine tools of one server: the stable catalog/run pair, and one
 * tool per verified routine kept in step with the files on disk. Every change
 * goes through `reload`, which never throws: a bad file loses its tool and
 * shows up in the catalog instead.
 */
export class RoutineTools {
  private readonly server: McpServer;
  private readonly callFn: CallFn;
  private readonly defaultSession: string;
  private readonly exposure: RoutineExposure;
  private readonly dirs: string[] | undefined;
  private readonly limits: McpLimits;
  private readonly routinesOnly: boolean;
  private readonly live = new Map<string, { tool: RegisteredTool; hash: string }>();
  private watchers: FSWatcher[] = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(server: McpServer, callFn: CallFn, defaultSession: string, exposure: RoutineExposure, opts: McpServerOptions = {}) {
    this.server = server;
    this.callFn = callFn;
    this.defaultSession = defaultSession;
    this.exposure = exposure;
    this.dirs = opts.dirs;
    this.limits = opts.limits ?? {};
    this.routinesOnly = opts.routinesOnly === true;
    this.registerStable();
    this.reload();
  }

  private catalog(): RoutineCatalog {
    return loadRoutines(this.dirs ?? routineDirs(), { trustedOnly: this.trustedOnly() });
  }

  /** An agent that may only run routines gets the ones a person approved. */
  private trustedOnly(): boolean {
    return this.routinesOnly || limitsInForce(this.limits).routines === 'trusted';
  }

  private registerStable(): void {
    this.server.registerTool(
      'rastro_routines',
      {
        description: 'Lists saved routines: what each does, its params, whether it is verified, and any problem.',
        inputSchema: {},
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      () => {
        try {
          return { content: [{ type: 'text', text: formatCatalog(this.catalog()) }] };
        } catch (err) {
          return errorResult(err);
        }
      },
    );
    this.server.registerTool(
      'rastro_routine_run',
      {
        description: 'Runs a saved routine by name with its params, verified or not. See rastro_routines.',
        inputSchema: {
          name: z.string(),
          params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
          engine: z.enum(['auto', 'browser', 'http']).optional().describe('auto (default) replays over http only when the routine has a verified recipe'),
          session: sessionField,
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      },
      async (args) => {
        const input = args as { name: string; params?: Record<string, unknown>; session?: string; engine?: EngineChoice };
        const routine = this.catalog().routines.find((r) => r.name === input.name);
        if (!routine) {
          const catalog = this.catalog();
          const problem = catalog.problems.find((p) => p.name === input.name);
          const text = problem
            ? `error: routine ${input.name} is unusable: ${problem.error}`
            : `error: no routine ${input.name}\nhint: list them with rastro_routines`;
          return { content: [{ type: 'text', text }], isError: true };
        }
        return this.run(routine, input.params ?? {}, input.session, input.engine);
      },
    );
  }

  private async run(routine: Routine, params: Record<string, unknown>, session?: string, engine: EngineChoice = 'auto'): Promise<CallToolResult> {
    const target = session ?? routine.tool.session ?? this.defaultSession;
    try {
      // Validate here too, so a bad value fails before a daemon (and a
      // browser) is started for nothing.
      const values = validateRoutineParams(routine.flow, params, { declaredSecretsOnly: true });
      const policy = limitsInForce(this.limits);
      assertWithin(policy, { allowWrite: writeHosts(routine.flow, values, policy) });
      const result = await dispatchRoutine(routine, params, target, { engine, callFn: this.callFn, timeoutMs: routineTimeoutMs(), trustedOnly: this.trustedOnly() });
      const data = result.data as { ok?: boolean } | null;
      return { content: buildContent(target, routine.name, result), isError: data?.ok === false };
    } catch (err) {
      if (isTimeout(err)) {
        const text = `routine ${routine.name} is still running in session ${target} or its outcome is unknown.\n` +
          'Do NOT run it again: check rastro_history to see how it ended.';
        return { content: [{ type: 'text', text }], isError: true };
      }
      return errorResult(err);
    } finally {
      // A first good run is what promotes a routine to its own tool.
      this.reload();
    }
  }

  /** Brings the per-routine tools in line with the files. Never throws. */
  reload(): void {
    if (this.exposure !== 'tools') return;
    let desired: Routine[];
    try {
      desired = this.catalog().routines.filter((r) => r.verified);
    } catch {
      desired = [];
    }
    const wanted = new Map(desired.map((r) => [r.name, r]));

    for (const [name, entry] of this.live) {
      const next = wanted.get(name);
      if (next === undefined || next.hash !== entry.hash) {
        entry.tool.remove();
        this.live.delete(name);
      }
    }
    for (const routine of desired) {
      if (this.live.has(routine.name)) continue;
      try {
        const tool = this.server.registerTool(
          routine.name,
          {
            description: routine.tool.description,
            inputSchema: routineInputShape(routine),
            annotations: annotationsFor(routine.tool),
          },
          // Re-read at call time: linking or verifying a recipe does not change
          // the flow's hash, so the routine captured here would never learn
          // about it and would run in the browser forever.
          (args) => this.run(this.catalog().routines.find((r) => r.name === routine.name) ?? routine, args as Record<string, unknown>),
        );
        this.live.set(routine.name, { tool, hash: routine.hash });
      } catch {
        // A schema the SDK rejects (a malformed enum, say) leaves the routine
        // reachable through rastro_routine_run, which reports the problem.
      }
    }
  }

  /** Current per-routine tool names, for tests and diagnostics. */
  liveTools(): string[] {
    return [...this.live.keys()].sort();
  }

  /** Watches the routine directories and the verification markers. */
  watch(): void {
    const markers = ['verified', 'trusted'].map((kind) => join(routinesStateDir(), kind));
    markers.forEach(ensurePrivateDir);
    for (const dir of [...(this.dirs ?? routineDirs()), ...markers]) {
      try {
        this.watchers.push(watch(dir, () => this.schedule()));
      } catch {
        // A directory that does not exist yet simply has nothing to watch.
      }
    }
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.reload(), RELOAD_DEBOUNCE_MS);
  }

  close(): void {
    if (this.timer) clearTimeout(this.timer);
    for (const w of this.watchers) w.close();
    this.watchers = [];
  }
}

export interface HttpOptions {
  host?: string;
  port?: number;
}

export async function runMcpServer(opts?: { session?: string; http?: HttpOptions } & McpServerOptions): Promise<void> {
  const session = opts?.session ?? process.env.RASTRO_SESSION ?? 'default';
  checkLimits(opts?.limits ?? {});
  if (opts?.http) {
    await runHttp(session, opts.http, opts);
    return;
  }
  let running = 0;
  let closed = false;
  const stop = (): void => {
    routineToolsOf(server)?.close();
    void server.close().finally(() => process.exit(0));
  };
  const counted: CallFn = async (...args) => {
    running++;
    try {
      return await call(...args);
    } finally {
      running--;
      // After the answer has been written.
      if (closed && running === 0) setTimeout(stop, 50);
    }
  };
  const server = createMcpServer(counted, session, opts ?? {});
  await server.connect(new StdioServerTransport());
  routineToolsOf(server)?.watch();
  // The end of the input is how a client says goodbye, on purpose or by
  // dying. The folder watchers would keep the process alive for ever. A call
  // under way gets a moment to answer; leaving cancels it in its session.
  process.stdin.once('close', () => {
    closed = true;
    if (running === 0) stop();
    else setTimeout(stop, LAST_ANSWER_MS);
  });
}

const LAST_ANSWER_MS = 2000;

async function runHttp(session: string, http: HttpOptions, opts: McpServerOptions): Promise<void> {
  const { token, source, path } = resolveToken();
  const host = http.host ?? '127.0.0.1';
  const running = await startHttpServer({
    host,
    ...(http.port !== undefined ? { port: http.port } : {}),
    token,
    createServer: () => createMcpServer(call, session, opts),
    onSession: (server) => routineToolsOf(server)?.watch(),
    onSessionClosed: (server) => routineToolsOf(server)?.close(),
  });
  // stderr, and never the token itself: whoever launched this may be an agent
  // whose transcript would then hold it.
  const where = source === 'env' ? 'RASTRO_MCP_TOKEN' : `${path}${source === 'new' ? ' (new)' : ''}`;
  console.error(`rastro mcp listening on ${running.url}`);
  console.error(`clients send "Authorization: Bearer <token>"; the token is in ${where}`);
  if (!isLoopback(host)) {
    console.error(`warning: bound to ${host}, not loopback: anyone who reaches it with the token drives this browser profile`);
  }
  const stop = (): void => {
    void running.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
