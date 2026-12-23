// What an emitted TypeScript client adds to the engine: typed parameters,
// where the session comes from, and a command line. A client is this file and
// the engine, copied, plus the recipe as data.

import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CookieJar } from '../jar.ts';
import { withFileLock } from './lock.ts';
import { replay } from './replay.ts';
import { staticUrl } from './template.ts';
import type { Runnable } from './types.ts';

export interface ClientParam {
  type?: 'string' | 'integer' | 'number' | 'boolean' | 'path' | 'url';
  enum?: string[];
  default?: string;
}

export interface ClientSpec {
  params: Record<string, ClientParam>;
  /** Environment variable each keyring parameter is read from. */
  env: Record<string, string>;
  recipe: Runnable;
}

export interface ClientOptions {
  cookie?: string;
  cookieFile?: string;
  allowFile?: (path: string) => boolean;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export interface ClientWrite {
  method: string;
  url: string;
  status?: number;
}

export interface ClientResult {
  outputs: Record<string, unknown>;
  finalUrl: string;
  requestsSent: number;
  writes: ClientWrite[];
  notes: string[];
}

export class ReplayError extends Error {
  /** The writes already sent when it failed: retrying could repeat them. */
  writes: ClientWrite[];
  constructor(message: string, writes: ClientWrite[]) {
    super(message);
    this.writes = writes;
  }
}

function expandUserPath(path: string): string {
  return path.startsWith('~/') ? homedir() + path.slice(1) : path;
}

/** Why a value cannot be this parameter, or undefined. The rules of Rastro's
 * own check of routine parameters. */
export function paramProblem(def: ClientParam, value: string): string | undefined {
  switch (def.type ?? 'string') {
    case 'integer':
      if (!/^-?[0-9]+$/.test(value)) return 'an integer';
      break;
    case 'number':
      if (value.trim() === '' || !Number.isFinite(Number(value))) return 'a number';
      break;
    case 'boolean':
      if (value !== 'true' && value !== 'false') return 'true or false';
      break;
    case 'url':
      if (!/^https?:\/\//i.test(value) || !URL.canParse(value)) return 'an http(s) URL';
      break;
    case 'path':
      if (!expandUserPath(value).startsWith('/')) return 'an absolute path';
      break;
    case 'string':
      break;
  }
  return def.enum && !def.enum.includes(value) ? `one of ${def.enum.join(', ')}` : undefined;
}

/** Everything that can be wrong with the call is found before the first request. */
function clientValues(spec: ClientSpec, given: Record<string, unknown>): Record<string, string> {
  const values: Record<string, string> = {};
  for (const name of Object.keys(given)) {
    if (!Object.hasOwn(spec.params, name)) throw new Error(`unknown parameter ${name}${Object.keys(spec.params).length > 0 ? ` (takes: ${Object.keys(spec.params).join(', ')})` : ''}`);
  }
  for (const [name, def] of Object.entries(spec.params)) {
    const raw = given[name] ?? def.default;
    if (raw === undefined) throw new Error(`missing parameter ${name}`);
    const value = String(raw);
    const problem = paramProblem(def, value);
    if (problem) throw new Error(`parameter ${name}: expected ${problem}, got ${JSON.stringify(value)}`);
    values[name] = value;
  }
  for (const [name, variable] of Object.entries(spec.env)) {
    const value = process.env[variable];
    if (value === undefined) throw new Error(`missing environment variable ${variable} (keyring parameter ${name})`);
    values[name] = value;
  }
  return values;
}

/** One Cookie header is one site's session: the first request's, never every host's. */
function addCookieHeader(jar: CookieJar, header: string, recipe: Runnable): void {
  const domain = staticUrl(recipe.requests[0]!.url)?.hostname;
  if (domain === undefined) return;
  for (const pair of header.split(';')) {
    const eq = pair.indexOf('=');
    if (eq > 0) jar.cookies.push({ name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim(), domain, hostOnly: true, path: '/', secure: false, expires: -1, transient: true });
  }
}

export async function runClient(spec: ClientSpec, given: Record<string, unknown>, options: ClientOptions): Promise<ClientResult> {
  const params = clientValues(spec, given);
  const hosts = new Set([...spec.recipe.requests.flatMap((r) => staticUrl(r.url)?.host ?? []), ...(spec.recipe.hosts ?? [])]);
  const named = options.cookieFile ?? process.env['RASTRO_COOKIES'];
  const file = named ? expandUserPath(named) : undefined;

  const run = async (): Promise<ClientResult> => {
    const jar = file === undefined ? new CookieJar() : new CookieJar(JSON.parse(readFileSync(file, 'utf8')) as CookieJar['cookies']);
    const header = options.cookie ?? process.env['COOKIE'];
    if (header) addCookieHeader(jar, header, spec.recipe);
    const done = await replay(spec.recipe, {
      params,
      jar,
      allowHost: (host) => hosts.has(host) || hosts.has(host.replace(/:[0-9]+$/, '')),
      readFile: (path) => {
        const full = expandUserPath(path);
        if (options.allowFile && !options.allowFile(full)) throw new Error(`file not allowed: ${full}`);
        return { name: basename(full), bytes: readFileSync(full) };
      },
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
    // Kept even after a failure: a session the site rotated is the only one left.
    if (file !== undefined && jar.changed) jar.save(file);
    const writes = done.writes.map(({ method, url, status }) => ({ method, url, ...(status === undefined ? {} : { status }) }));
    if (!done.ok) throw new ReplayError(done.reason ?? 'failed', writes);
    return { outputs: done.outputs, finalUrl: done.finalUrl ?? '', requestsSent: done.requestsSent, writes, notes: done.notes };
  };
  return file === undefined ? run() : withFileLock(`${file}.lock`, run);
}

/** Runs when the file is the program, also through a symbolic link. */
export function isMain(moduleUrl: string): boolean {
  try {
    return process.argv[1] !== undefined && moduleUrl === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

export async function clientMain(spec: ClientSpec, argv: string[]): Promise<number> {
  const given: Record<string, string> = {};
  const options: ClientOptions = {};
  // A parameter named like one of the client's own options is passed as --param-NAME.
  const flag = (name: string): string => (name === 'cookie' || name === 'cookie-file' ? `--param-${name}` : `--${name}`);
  for (let i = 0; i < argv.length; i += 2) {
    const [arg, value] = [argv[i]!, argv[i + 1]];
    if (!arg.startsWith('--') || value === undefined) {
      const params = Object.entries(spec.params).map(([name, def]) => (def.default === undefined ? `${flag(name)} <value>` : `[${flag(name)} <value>]`));
      console.error(['usage: node', basename(process.argv[1] ?? 'client'), ...params, '[--cookie-file <path>]', '[--cookie <header>]'].join(' '));
      return 2;
    }
    if (arg === '--cookie-file') options.cookieFile = value;
    else if (arg === '--cookie') options.cookie = value;
    else given[arg.replace(/^--(param-)?/, '')] = value;
  }
  try {
    const result = await runClient(spec, given, options);
    console.log(JSON.stringify(result, null, 2));
    for (const note of result.notes) console.error(`note: ${note}`);
    return 0;
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    if (err instanceof ReplayError && err.writes.length > 0) console.error(`writes already sent: ${JSON.stringify(err.writes)} (do not retry blindly; no status means no answer came, and it may have been processed)`);
    return 1;
  }
}
