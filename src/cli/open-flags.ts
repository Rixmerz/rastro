// The flags of `rastro open` that say what the browser starts with.

import type { ParseArgsConfig } from 'node:util';
import type { OpenDefaults } from '../core/config.ts';
import { splitList, UsageError } from './args.ts';

export const SETTING_FLAGS = {
  locale: { type: 'string' },
  timezone: { type: 'string' },
  geolocation: { type: 'string' },
  permissions: { type: 'string' },
  'color-scheme': { type: 'string' },
  'user-agent': { type: 'string' },
  header: { type: 'string', multiple: true },
  proxy: { type: 'string' },
  'http-auth': { type: 'string' },
  attach: { type: 'string' },
} satisfies ParseArgsConfig['options'];

type Values = Record<string, string | boolean | (string | boolean)[] | undefined>;

function parseHeaders(lines: string[]): Record<string, string> | undefined {
  if (lines.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const line of lines) {
    if (line === '') continue; // --header '' drops the ones there were
    const colon = line.indexOf(':');
    if (colon <= 0) throw new UsageError('--header expects "Name: value"');
    out[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return out;
}

/** `settings`, `attach` and `defaults` of the `open` call; what was not given
 * is left out, so the engine can tell "not said" from "emptied". */
export function settingParams(values: Values, projectDefaults: OpenDefaults | undefined): Record<string, unknown> {
  const text = (name: string): string | undefined => (typeof values[name] === 'string' ? values[name] : undefined);
  const headers = values.header;
  const settings = Object.fromEntries(
    Object.entries({
      locale: text('locale'),
      timezone: text('timezone'),
      geolocation: text('geolocation'),
      permissions: splitList(text('permissions')),
      colorScheme: text('color-scheme'),
      userAgent: text('user-agent'),
      headers: parseHeaders(Array.isArray(headers) ? headers.filter((h) => typeof h === 'string') : []),
      proxy: text('proxy'),
      httpAuth: text('http-auth'),
    }).filter(([, value]) => value !== undefined),
  );
  const attach = text('attach');
  // Their browser, as they have it: a project's settings do not apply.
  const defaults = attach === undefined ? projectDefaults : undefined;
  return {
    ...(Object.keys(settings).length > 0 ? { settings } : {}),
    ...(attach !== undefined ? { attach } : {}),
    ...(defaults !== undefined ? { defaults } : {}),
  };
}
