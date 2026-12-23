// The last line of defence before a recipe touches disk: whatever the compiler
// believed, no secret, cookie or key of the session may be in the text.

import { createHash } from 'node:crypto';
import type { RequestRecord } from '../core/types.ts';
import { isFixedCredential } from './classify.ts';
import { stringifyRecipe, type Recipe } from './recipe.ts';
import { headerOf, NotLinkable } from './traffic.ts';

export interface CredentialInput {
  cookies: { name: string; value: string }[];
  /** True when `text` contains a value the daemon knows to be secret. */
  containsSecret(text: string): boolean;
  params: Record<string, string>;
  secretParams: string[];
  requests: RequestRecord[];
}

/** Base64 of `value` wherever it starts inside a longer text (`user:password`),
 * without the ends that depend on its neighbours. */
function base64Cores(value: string): string[] {
  const bytes = Buffer.from(value);
  return [0, 1, 2].flatMap((offset) => {
    const text = Buffer.concat([Buffer.alloc(offset), bytes]).toString('base64').replace(/=+$/, '');
    const start = offset === 0 ? 0 : offset + 1;
    const end = (bytes.length + offset) % 3 === 0 ? text.length : text.length - 1;
    const core = text.slice(start, end);
    return core.length < 6 ? [] : [core, core.replace(/\+/g, '-').replace(/\//g, '_')];
  });
}

function writtenForms(value: string): string[] {
  const json = JSON.stringify(value).slice(1, -1);
  return [
    value,
    json,
    JSON.stringify(json).slice(1, -1),
    encodeURIComponent(value),
    encodeURIComponent(value).replace(/%20/g, '+'),
    ...base64Cores(value),
    ...['md5', 'sha1', 'sha256', 'sha512'].flatMap((h) => {
      const digest = createHash(h).update(value).digest();
      return [digest.toString('hex'), digest.toString('hex').toUpperCase(), digest.toString('base64').replace(/=+$/, '')];
    }),
  ];
}

export function assertNoCredentials(recipe: Recipe, input: CredentialInput): void {
  // YAML may fold or escape a long text, so the values are looked for as they are too.
  const text = `${stringifyRecipe(recipe)}\n${JSON.stringify(recipe)}`;
  const refuse = (what: string): never => {
    throw new NotLinkable(`the recipe would contain ${what}; nothing was written`);
  };
  const leaks = (value: string): boolean => writtenForms(value).some((f) => text.includes(f));

  if (input.containsSecret(text)) refuse('a secret value');
  for (const name of input.secretParams) {
    const value = input.params[name];
    if (value !== undefined && value.length >= 4 && leaks(value)) refuse(`the secret param ${name}`);
  }
  for (const cookie of input.cookies) {
    if (cookie.value.length >= 8 && leaks(cookie.value)) refuse(`the value of cookie ${cookie.name}`);
  }
  for (const request of input.requests) {
    const auth = headerOf(request.requestHeaders, 'authorization');
    const token = auth?.replace(/^\S+\s+/, '');
    if (token !== undefined && token.length >= 8 && leaks(token)) refuse('an Authorization value');
  }

  // A fixed value under a credential's name, wherever it ended up.
  const look = (node: unknown, key: string): void => {
    if (typeof node === 'string' && isFixedCredential(node, key)) refuse(`a fixed value for ${key}; declare it as a secret param of the flow and link again`);
    else if (Array.isArray(node)) node.forEach((v) => look(v, key));
    else if (node !== null && typeof node === 'object') for (const [k, v] of Object.entries(node)) look(v, k);
  };
  for (const r of recipe.requests) {
    look(r.json, '');
    look(r.headers, '');
    for (const f of [...(r.query ?? []), ...(r.form ?? []), ...(r.multipart ?? []), ...(r.submit?.set ?? [])]) look(f.value, f.name);
  }
}
