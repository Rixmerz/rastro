// The settings a session's browser starts with: language, time zone, place,
// colours, identity, proxy and HTTP login. One module holds their names, their
// checks, what Playwright gets and how they are told back; screen size is the
// exception, because it can change without a relaunch (viewport.ts).

import { isDeepStrictEqual } from 'node:util';
import type { BrowserContextOptions, LaunchOptions } from 'playwright-core';
import { z } from 'zod';
import { RastroError } from '../core/types.ts';
import { parseSecretRef, secretGet } from '../security/vault.ts';
import { isSensitiveFieldName } from '../security/redact.ts';
import { sanitize } from '../format/text.ts';

/** Also the MCP argument, so it stays short: every agent pays for it. */
export const settingsShape = {
  locale: z.string().optional().describe('es-CL'),
  timezone: z.string().optional().describe('Europe/Madrid'),
  geolocation: z.string().optional().describe('lat,lon'),
  permissions: z.array(z.string()).optional(),
  colorScheme: z.enum(['light', 'dark', 'no-preference']).optional(),
  userAgent: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional().describe('sent to every host'),
  proxy: z.string().optional().describe('http://host:port'),
  httpAuth: z.string().optional().describe('user:secret:<keyring name>'),
};

export const SettingsSchema = z.strictObject(settingsShape);
/** `httpAuthOrigin` is worked out by `loginSite`, never asked for. */
export type Settings = z.infer<typeof SettingsSchema> & { httpAuthOrigin?: string };

/** Ties an HTTP login to the site being opened. Without that, the browser gives
 * the password to any server that answers 401, a third party's frame included. */
export function loginSite(settings: Settings, url: string | undefined): Settings {
  if (!settings.httpAuth) return settings;
  const origin = url !== undefined && /^https?:/.test(url) ? new URL(url).origin : undefined;
  if (origin === undefined) throw new RastroError('an HTTP login needs the site it is for', 'rastro open <url> --http-auth user:secret:<name>', 'usage');
  return { ...settings, httpAuthOrigin: origin };
}

/** `next` over `current`; an empty value takes a setting away. */
export function mergeSettings(current: Settings, next: Settings): Settings {
  const out: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(next)) {
    if (value === undefined) continue;
    const empty = typeof value === 'object' ? Object.keys(value).length === 0 : value === '';
    if (empty) delete out[key];
    else out[key] = value;
  }
  if (out.httpAuth === undefined) delete out.httpAuthOrigin;
  return out as Settings;
}

export function sameSettings(a: Settings, b: Settings): boolean {
  return isDeepStrictEqual(a, b);
}

type ContextOptions = Pick<
  BrowserContextOptions,
  'locale' | 'timezoneId' | 'geolocation' | 'permissions' | 'colorScheme' | 'userAgent' | 'extraHTTPHeaders' | 'httpCredentials'
> &
  Pick<LaunchOptions, 'proxy'>;

export interface ResolvedSettings {
  options: ContextOptions;
  /** Values that must never be printed again. */
  secrets: string[];
}

function parseGeolocation(value: string): { latitude: number; longitude: number; accuracy?: number } {
  const parts = value.split(',').map((p) => p.trim());
  const [latitude = NaN, longitude = NaN, accuracy] = parts.map(Number);
  const ok = (parts.length === 2 || parts.length === 3) && !parts.includes('') && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 && (accuracy === undefined || accuracy >= 0);
  if (!ok) throw new RastroError(`bad geolocation "${value}"`, 'latitude,longitude in degrees, e.g. -33.45,-70.66', 'usage');
  return { latitude, longitude, ...(accuracy !== undefined ? { accuracy } : {}) };
}

function parseProxy(value: string): { server: string; username?: string; password?: string } {
  const text = value.includes('://') ? value : `http://${value}`;
  const url = URL.canParse(text) ? new URL(text) : undefined;
  if (url === undefined || !/^(?:https?|socks[45]):$/.test(url.protocol) || url.hostname === '') {
    // Not echoed: it may carry a password.
    throw new RastroError('bad proxy', 'http://host:port, https://, socks5:// or socks4://, with user:password@ when it asks for one', 'usage');
  }
  return {
    server: `${url.protocol}//${url.host}`,
    ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
  };
}

/** Headers the browser owns. Setting them breaks requests or, for cookies,
 * hands one site's session to all the others. */
const OWN_HEADERS = /^(?:host|content-length|connection|transfer-encoding|cookie|origin|referer|sec-.*|proxy-.*)$/i;

function checkHeaders(headers: Record<string, string>): void {
  for (const [name, value] of Object.entries(headers)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\r\n\0]/.test(value)) throw new RastroError(`bad header "${sanitize(name, 40)}"`, 'one line, Name: value', 'usage');
    if (OWN_HEADERS.test(name)) throw new RastroError(`the ${name} header is the browser's own`, undefined, 'usage');
  }
}

function parseHttpAuth(value: string): { username: string; password: string } {
  const colon = value.indexOf(':');
  if (colon <= 0) throw new RastroError('bad HTTP login', 'user:secret:<name> (kept in the keyring: rastro secret set <name>) or user:password', 'usage');
  const username = value.slice(0, colon);
  const given = value.slice(colon + 1);
  const name = parseSecretRef(given);
  if (name === null) return { username, password: given };
  const stored = secretGet(name);
  if (stored === null) throw new RastroError(`no secret ${name}`, `rastro secret set ${name}`);
  return { username, password: stored };
}

/** Checks every setting and turns them into what Playwright launches with. */
export function resolveSettings(s: Settings): ResolvedSettings {
  const options: ContextOptions = {};
  const secrets: string[] = [];
  if (s.locale !== undefined) {
    try {
      options.locale = Intl.getCanonicalLocales(s.locale)[0]!;
    } catch {
      throw new RastroError(`bad locale "${s.locale}"`, 'a language tag, e.g. es-CL or en-GB', 'usage');
    }
  }
  if (s.timezone !== undefined) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: s.timezone });
    } catch {
      throw new RastroError(`unknown time zone "${s.timezone}"`, 'an IANA name, e.g. Europe/Madrid', 'usage');
    }
    options.timezoneId = s.timezone;
  }
  const permissions = new Set(s.permissions ?? []);
  if (s.geolocation !== undefined) {
    options.geolocation = parseGeolocation(s.geolocation);
    // A place no site may ask for is not what whoever set one wanted.
    permissions.add('geolocation');
  }
  if (permissions.size > 0) options.permissions = [...permissions];
  if (s.colorScheme !== undefined) options.colorScheme = s.colorScheme;
  if (s.userAgent !== undefined) {
    if (/[\r\n\0]/.test(s.userAgent)) throw new RastroError('bad user agent', 'one line', 'usage');
    options.userAgent = s.userAgent;
  }
  if (s.headers !== undefined) {
    checkHeaders(s.headers);
    options.extraHTTPHeaders = s.headers;
    for (const [name, value] of Object.entries(s.headers)) if (isSensitiveFieldName(name) || /^authorization$/i.test(name)) secrets.push(value);
  }
  if (s.proxy !== undefined) {
    options.proxy = parseProxy(s.proxy);
    if (options.proxy.password) secrets.push(options.proxy.password);
  }
  if (s.httpAuth !== undefined) {
    const login = parseHttpAuth(s.httpAuth);
    if (s.httpAuthOrigin === undefined) throw new RastroError('an HTTP login needs the site it is for', undefined, 'usage');
    options.httpCredentials = { ...login, origin: s.httpAuthOrigin };
    secrets.push(login.password);
  }
  return { options, secrets };
}

/** `locale es-CL · proxy http://10.0.0.1:3128`: values only where they say
 * something and give nothing away. */
export function describeSettings(s: Settings): string {
  const parts: string[] = [];
  if (s.locale !== undefined) parts.push(`locale ${s.locale}`);
  if (s.timezone !== undefined) parts.push(`timezone ${s.timezone}`);
  if (s.geolocation !== undefined) parts.push(`location ${s.geolocation}`);
  if (s.permissions !== undefined) parts.push(`permissions ${s.permissions.join(',')}`);
  if (s.colorScheme !== undefined) parts.push(`${s.colorScheme} colours`);
  if (s.userAgent !== undefined) parts.push(`user agent ${sanitize(s.userAgent, 40)}`);
  if (s.headers !== undefined) parts.push(`headers ${Object.keys(s.headers).join(',')}`);
  if (s.proxy !== undefined) parts.push(`proxy ${parseProxy(s.proxy).server}`);
  if (s.httpAuth !== undefined) parts.push(`HTTP login ${s.httpAuth.slice(0, s.httpAuth.indexOf(':'))} for ${s.httpAuthOrigin ?? 'no site'}`);
  return parts.join(' · ');
}
