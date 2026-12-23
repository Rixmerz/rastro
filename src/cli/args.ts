// Argument parsing helpers shared by src/cli/main.ts.

import { resolve } from 'node:path';
import type { RpcMethod } from '../core/types.ts';

/** A usage/argument mistake — CLI exits 2, distinct from a daemon-side error (exit 1). */
export class UsageError extends Error {}

export interface GlobalFlags {
  session: string;
  /** Named with -s or $RASTRO_SESSION, rather than by default. */
  named: boolean;
  json: boolean;
  help: boolean;
  version: boolean;
  rest: string[];
}

/** Extracts -s/--session, --json, -h/--help, --version wherever they appear. */
export function parseGlobalFlags(argv: string[]): GlobalFlags {
  const rest: string[] = [];
  let session = process.env.RASTRO_SESSION ?? 'default';
  let named = process.env.RASTRO_SESSION !== undefined;
  let json = false;
  let help = false;
  let version = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-s' || arg === '--session') {
      const value = argv[++i];
      if (value === undefined) throw new UsageError('--session requires a value');
      session = value;
      named = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--version') {
      version = true;
    } else if (arg !== undefined) {
      rest.push(arg);
    }
  }
  return { session, named, json, help, version, rest };
}

/** Resolves a user-supplied path against the CLI's cwd, before it crosses to the daemon. */
export function resolvePath(path: string): string {
  return resolve(process.cwd(), path);
}

export function splitList(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function toNumber(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (Number.isNaN(n)) throw new UsageError(`${flag} expects a number, got "${value}"`);
  return n;
}

/** `k=v` pairs (repeated `--param`) into an object. */
export function parseKeyValues(pairs: string[] | undefined, flag: string): Record<string, string> | undefined {
  if (pairs === undefined || pairs.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    if (eq === -1) throw new UsageError(`${flag} expects key=value, got "${pair}"`);
    out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

/** Takes `--timeout-ms n` out of the arguments of a command that acts. */
export function takeTimeout(args: string[]): { args: string[]; timeoutMs?: number } {
  const at = args.findIndex((a) => a === '--timeout-ms' || a.startsWith('--timeout-ms='));
  if (at === -1) return { args };
  const inline = args[at]!.includes('=');
  const timeoutMs = Number(inline ? args[at]!.split('=')[1] : args[at + 1]);
  if (!(timeoutMs > 0)) throw new UsageError('--timeout-ms expects a number of milliseconds');
  return { args: args.filter((_, i) => i !== at && (inline || i !== at + 1)), timeoutMs };
}

export interface Dispatch {
  method: RpcMethod;
  params: Record<string, unknown>;
}

export const USAGE: Record<string, string> = {
  open: 'rastro open [url|host|file] [--profile browser[:profile]|rastro] [--copy] [--headed] [--allow-write h1,h2] [--allow-upload dir,dir] [--allow-file dir,dir] [--allow-hosts h1,h2] [--approve-writes] [--dialogs accept|dismiss] [--pw-trace] [--quiet-ms n] [--max-window-ms n] [--timeout-ms n] [--viewport WxH|mobile|tablet] [--mobile] [--locale es-CL] [--timezone Europe/Madrid] [--geolocation lat,lon] [--permissions a,b] [--color-scheme light|dark] [--user-agent ua] [--header "Name: value" ...] [--proxy url|none] [--http-auth user:secret:name] | rastro open [url] --attach <port|ws://…|chrome>',
  goto: 'rastro goto <url|host|file>',
  viewport: 'rastro viewport [WxH|mobile|tablet|desktop] [--mobile] [--scale n]',
  back: 'rastro back',
  forward: 'rastro forward',
  reload: 'rastro reload',
  view: 'rastro view [region] [--find text] [--from n] [--urls] [--all]',
  read: 'rastro read [region|ref] [--find text] [--max n] | rastro read --markdown|--llms [--find text] [--max n]',
  act: 'rastro act <ref> <click|dblclick|fill|clear|type|press|select|check|uncheck|hover|scroll|upload|drag> [value] (same as rastro <kind> <ref> [value])',
  click: 'rastro click <ref>|--text "exact text" [--button right|middle] [--modifiers Control,Shift] [--dialog accept|dismiss] [--dialog-text t]',
  fill: 'rastro fill <ref>|--text label <value>|--from secret:name|--stdin [--submit ref | --press Enter] | rastro fill <ref>=<value> <ref>=<value>... [--submit ref | --press Enter] [--secret] [--dialog accept|dismiss]',
  clear: 'rastro clear <ref>',
  type: 'rastro type <ref> <text>|--from secret:name|--stdin [--secret]',
  press: 'rastro press [ref] <key> (Enter, Escape, Control+k...)',
  select: 'rastro select <ref> <option> [option...]',
  check: 'rastro check <ref>',
  uncheck: 'rastro uncheck <ref>',
  hover: 'rastro hover <ref>',
  dblclick: 'rastro dblclick <ref>|--text "exact text" [--button right|middle] [--modifiers Control,Shift]',
  scroll: 'rastro scroll [ref] [up|down|left|right|top|bottom|50%] [--until text]',
  upload: 'rastro upload <ref> <file> [file...]',
  drag: 'rastro drag <ref> <target ref|"text">',
  wait: 'rastro wait <text> | --gone text | --url /path/* | --ref e5 | --download | --ms n [--timeout-ms n]',
  dialog: 'rastro dialog [accept [text] | dismiss] (answers what the next action asks)',
  steps: 'rastro steps "click e5" "wait Done" "read main" [--keep-going]',
  detail: 'rastro detail <ref>',
  history: 'rastro history [--limit n] [--from id] [--to id]',
  effects: 'rastro effects <id> [--all]',
  trace: 'rastro trace [--action id] [--since ms] [--type a,b] [--bg] [--limit n] | rastro trace [--find text] [--url part] [--method M] [--status 404|5xx|failed|pending] [--action id] [--limit n]',
  request: 'rastro request <id> [--body] [--full] [--curl] [--reveal]',
  snapshot: 'rastro snapshot <id> [--before|--after]',
  screenshot: 'rastro screenshot [path] [--full] [--force]',
  console: 'rastro console [--errors] [--all] [--limit n]',
  cookies: 'rastro cookies [--reveal]',
  storage: 'rastro storage [--reveal]',
  tabs: 'rastro tabs [select t2 | close t2]',
  eval: 'rastro eval <expr> [--ref e5]',
  'page-tool': "rastro page-tool [name] ['{\"json\": \"input\"}']",
  downloads: 'rastro downloads',
  report: 'rastro report [path.html]',
  session: 'rastro session export <file.json> | rastro session import <file.json>',
  doctor: 'rastro doctor',
  replay: 'rastro replay <requestId> [--yes]',
  allow: 'rastro allow [--write h1,h2] [--upload dir,dir] [--file dir,dir] [--host h1,h2]',
  approve: 'rastro approve [w1]',
  deny: 'rastro deny <w1>',
  export: 'rastro export <har|perfetto|pw-trace> [path] [--bodies] [--reveal] [--force]',
  'record start': 'rastro record start [url] [--continue <name|file> [--at n] [--param k=v ...]]',
  'record stop': 'rastro record stop [--save name|file]',
  kill: 'rastro [-s name] kill [--force]',
  secret: 'rastro secret set <name> [--host h1,h2] [--stdin] | rastro secret bind <name> --host h1,h2 | rastro secret list | rastro secret rm <name>',
  'flow save': 'rastro flow save <name|file> [--from id] [--to id] [--name n]',
  'flow run': 'rastro flow run <name|file> [--from n] [--param k=v ...]',
  'flow check': 'rastro flow check <name|file> [--param k=v ...]',
  'flow export': 'rastro flow export <name|file> [--out path] [--playwright]',
  'flow link': 'rastro flow link <name|file> [--param k=v ...] [--from id --to id]',
  'flow emit': 'rastro flow emit <name|file> [--lang ts|py] [--out path]',
  'flow import': 'rastro flow import <chrome.json> <out.yaml>',
  routine: 'rastro routine list | rastro routine show <name> | rastro routine trust <name> [--revoke] | rastro routine run <name> [--param k=v ...] [--engine auto|browser|http]',
  'routine list': 'rastro routine list',
  'routine show': 'rastro routine show <name>',
  'routine trust': 'rastro routine trust <name> [--revoke]',
  'routine run': 'rastro routine run <name> [--param k=v ...] [--engine auto|browser|http]',
  flood:
    'rastro flood <url> [--name n] [--workers 2] [--depth 3] [--budget 300] [--time 10m] [--rate 2] [--concurrency 2] [--hosts a,b] [--skip a,b] [--include a,b] [--ignore-robots] [--no-fill] [--md-budget 4000] [--quiet-ms n] [--timeout-ms n] [--force] [--detach] | rastro flood status|show|resume|stop|rm|list',
  'flood status': 'rastro flood status [name]',
  'flood show': 'rastro flood show <name> [S#|E#] [--md-budget n]',
  'flood resume': 'rastro flood resume <name> [--from S#] [--depth n|+n] [--budget n] [--time 10m] [--workers n] [--detach]',
  'flood stop': 'rastro flood stop <name>',
  'flood rm': 'rastro flood rm <name>',
  'flood list': 'rastro flood list',
  profiles: 'rastro profiles',
  profile: 'rastro profile [show] | rastro profile use <browser[:profile]> [--allow-write h1,h2] [--copy] | rastro profile use rastro',
  gc: 'rastro gc [--older-than 30d] [--max-size mb] [--dry-run]',
  purge: 'rastro purge <session> --yes',
  status: 'rastro status',
  close: 'rastro close [--keep-raw]',
  mcp: 'rastro mcp [--routines tools|catalog|off] [--routines-only] [-s name] [--allow-write h1,h2] [--allow-hosts h1,h2] [--allow-upload dir,dir] [--allow-file dir,dir] [--allow-profile browser[:profile],...] [--http [--host 127.0.0.1] [--port 7713]]',
};

export const TOP_LEVEL_HELP = `rastro — a browser for AI agents

usage: rastro [-s|--session name] [--json] <command> [args]

commands:
  open, goto, back, forward, reload
  view, read, wait, dialog, steps
  click, fill, clear, type, press, select, check, uncheck, hover, dblclick, scroll, upload, drag
  detail, history, effects, trace, request, snapshot, screenshot
  console, cookies, storage, downloads, tabs, viewport, eval, replay, page-tool
  export, report, session export|import
  allow, approve, deny
  record start|stop, flow save|run|check|link|emit|export|import
  routine list|show|trust|run
  flood <url>, flood status|show|resume|stop|rm|list
  secret set|bind|list|rm
  profiles, profile [show|use]
  status, close, kill, gc, purge, mcp, doctor

global flags:
  -s, --session <name>   session to use (default: $RASTRO_SESSION or "default")
  --timeout-ms <n>       give up on this command's action after n ms (default: 5000 for an action, 30000 for a navigation)
  --json                 print one JSON line: {schemaVersion, ok, data} or {schemaVersion, ok: false, error}
  -h, --help             show this help, or "rastro <command> --help"
  --version              print the version

exit codes: 0 success, 1 runtime error or failed flow, 2 usage error,
3 a flow stopped at something only a person can answer (captcha, one-time code, login).

run "rastro <command> --help" for a command's usage line.`;
