// The one answer to "which proxy does this request go through": the session's
// own (`open --proxy`), else the environment's. The browser, `replay`, HTTP
// recipes and flood workers all ask here; each used to have its own idea.

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { writePrivateFile } from './files.ts';
import { join } from 'node:path';
import { ensurePrivateDir, type SessionPaths } from './paths.ts';
import { RastroError } from './types.ts';

/** Playwright's shape, so it can be handed over as it is. */
export interface ProxySettings {
  server: string;
  bypass?: string;
  username?: string;
  password?: string;
}

/** Never proxied, as every browser does by default. */
const LOOPBACK = 'localhost,127.0.0.1,::1';
const SCHEMES = new Set(['http:', 'https:', 'socks4:', 'socks5:']);

export function parseProxy(text: string, bypass = LOOPBACK): ProxySettings {
  const full = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
  const url = URL.canParse(full) ? new URL(full) : undefined;
  if (!url || url.hostname === '' || !SCHEMES.has(url.protocol)) {
    // The text is not repeated: it may hold the proxy's password.
    throw new RastroError('cannot read the proxy address', 'use http://host:port, socks5://host:port or http://user:password@host:port; "none" removes it');
  }
  const settings: ProxySettings = { server: `${url.protocol}//${url.host}`, bypass };
  if (url.username) settings.username = decodeURIComponent(url.username);
  if (url.password) settings.password = decodeURIComponent(url.password);
  return settings;
}

function bypassed(host: string, list: string): boolean {
  const name = host.replace(/^\[|\]$/g, '').toLowerCase();
  return list
    .split(',')
    .map((s) => s.trim().toLowerCase().replace(/:\d+$/, (port, at: number, all: string) => (all.indexOf(':') === at ? '' : port)).replace(/^\*?\./, ''))
    .some((entry) => entry === '*' || (entry !== '' && (name === entry || name.endsWith(`.${entry}`))));
}

function proxyFromEnv(url: URL, env: NodeJS.ProcessEnv): ProxySettings | undefined {
  const read = (name: string): string | undefined => env[name] || env[name.toUpperCase()] || undefined;
  const value = read(url.protocol === 'https:' ? 'https_proxy' : 'http_proxy') ?? read('all_proxy');
  if (value === undefined) return undefined;
  const noProxy = read('no_proxy');
  return parseProxy(value, noProxy === undefined ? LOOPBACK : `${LOOPBACK},${noProxy}`);
}

function fileOf(paths: SessionPaths): string {
  return join(paths.root, 'proxy.json');
}

/** Remembers the session's proxy; `null` forgets it. 0600: it may hold a password. */
export function saveProxy(paths: SessionPaths, proxy: ProxySettings | null): void {
  if (proxy === null) {
    rmSync(fileOf(paths), { force: true });
    return;
  }
  ensurePrivateDir(paths.root);
  writePrivateFile(fileOf(paths), JSON.stringify(proxy), { replace: true });
}

export function loadProxy(paths: SessionPaths): ProxySettings | undefined {
  if (!existsSync(fileOf(paths))) return undefined;
  try {
    return JSON.parse(readFileSync(fileOf(paths), 'utf8')) as ProxySettings;
  } catch {
    throw new RastroError(`cannot read ${fileOf(paths)}`, 'set it again: rastro open --proxy <url>, or --proxy none');
  }
}

/** The `--proxy` text that gives another session the same proxy. */
export function proxyUrl(proxy: ProxySettings): string {
  if (proxy.username === undefined) return proxy.server;
  const url = new URL(proxy.server);
  const credentials = [proxy.username, ...(proxy.password === undefined ? [] : [proxy.password])].map(encodeURIComponent).join(':');
  return `${url.protocol}//${credentials}@${url.host}`;
}

/** The proxy a request to `target` must use, or undefined to go direct. */
export function proxyFor(paths: SessionPaths, target: string, env: NodeJS.ProcessEnv = process.env): ProxySettings | undefined {
  const url = new URL(target);
  const proxy = loadProxy(paths) ?? proxyFromEnv(url, env);
  return proxy === undefined || bypassed(url.hostname, proxy.bypass ?? '') ? undefined : proxy;
}

/**
 * `fetch` for a session's HTTP replays, through its proxy when it has one.
 * Node's own `fetch` has no proxy support; Playwright's client does (tunnels,
 * SOCKS, credentials), and is loaded only when a proxy is really in the way.
 */
export function sessionFetch(paths: SessionPaths, env: NodeJS.ProcessEnv = process.env): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const proxy = proxyFor(paths, request.url, env);
    if (proxy === undefined) return fetch(input, init);
    const { request: api } = await import('playwright-core');
    const context = await api.newContext({ proxy });
    try {
      const body = init?.body == null ? undefined : Buffer.from(await request.arrayBuffer());
      const res = await context.fetch(request.url, {
        method: request.method,
        headers: Object.fromEntries(request.headers),
        ...(init?.redirect === 'manual' ? { maxRedirects: 0 } : {}),
        timeout: 30_000,
        ...(body === undefined ? {} : { data: body }),
        ...(init?.signal ? { signal: init.signal } : {}),
      });
      const headers = new Headers();
      // Already decoded, so its encoding and length no longer describe it.
      for (const { name, value } of res.headersArray()) if (!/^content-(?:encoding|length)$/i.test(name)) headers.append(name, value);
      const empty = res.status() === 204 || res.status() === 205 || res.status() === 304;
      return new Response(empty ? null : new Uint8Array(await res.body()), { status: res.status(), statusText: res.statusText(), headers });
    } catch (err) {
      // Callers read the code to tell "never left" from "no answer".
      const code = /\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|CERT_[A-Z_]+|DEPTH_[A-Z_]+)\b/.exec(err instanceof Error ? err.message : '')?.[1];
      if (code !== undefined && err instanceof Error) Object.assign(err, { code });
      const message = (err instanceof Error ? err.message : String(err)).split('\n')[0]!;
      throw new Error(`${message} (through the proxy ${proxy.server})`, { cause: err });
    } finally {
      await context.dispose();
    }
  };
}
