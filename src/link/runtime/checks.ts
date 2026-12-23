// How a replay knows the site said no. Many sites say it with a 200 or with a
// redirect, so the status alone proves little.

import { mentions } from './text.ts';
import type { Answer } from './types.ts';

/** A path with its query names. A new name (`error`, `pending`) is how many sites say no with a redirect. */
export function landing(href: string): string {
  const url = new URL(href);
  const names = [...new Set(url.searchParams.keys())].map(encodeURIComponent).sort().join('&');
  return url.pathname + (names ? `?${names}` : '');
}

export function landsOn(pattern: string, href: string): boolean {
  const glob = pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/?]+');
  return new RegExp(`^${glob}$`).test(landing(href));
}

/** Why a 200 is not a yes: an error field the recording did not have, or a flag that changed. */
export function answerProblem(answer: Answer, body: string): string | undefined {
  let got: unknown;
  try {
    got = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (got === null || typeof got !== 'object' || Array.isArray(got)) return undefined;
  for (const [key, want] of Object.entries(answer)) {
    const v = (got as Record<string, unknown>)[key];
    const empty = v === undefined || v === null || v === false || v === '' || (Array.isArray(v) && v.length === 0);
    if (want === null ? !empty : v !== want) return `${key}: ${(JSON.stringify(v) ?? 'missing').slice(0, 160)}`;
  }
  return undefined;
}

export function missingText(says: string[], body: string): string | undefined {
  return says.find((text) => !mentions(body, text));
}
