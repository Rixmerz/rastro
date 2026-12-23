// What kind of value a request sent, judged by its shape and its field's name.
// Only decides what is worth tracing and what to refuse or warn about: the
// proof that a recipe is right is comparing it with a second browser run.

import type { GeneratedKind } from './runtime/types.ts';

/** Proof made for one request: a signature over it, a solved captcha. */
const ONE_TIME = /(^|[-_])(signature|sig|hmac)$|(turnstile|captcha).*(response|token)$|^captcha$/i;
/** A key that makes the server ignore a repeated request. */
const DEDUP_KEY = /idempot|request.?id|correlation|nonce|mutation|dedup|client.?(token|id|ref)/i;
/** A name that says its value opens something. Recipes are files, and files get shared. */
const CREDENTIAL_NAME = /api[-_]?key|secret(?!ar)|passw|credential|contrase|(^|[-_])(pwd|passcode|pin|otp|cvv|cvc)$|(^|[-_])(auth|session|access|bearer|refresh)[-_]?(token|id|key)$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Worth tracing to an earlier response: has a digit, or is long and not a
 * phrase. Words, identifiers and labels are constants of the page. */
export function looksDynamic(value: string): boolean {
  if (/\s/.test(value) && !/\d/.test(value)) return false;
  if (/\d/.test(value)) return true;
  return value.length >= 20 && /[a-z]/.test(value) && /[A-Z]/.test(value);
}

/** Long, random-looking: likely a token that will be stale. */
export function looksLikeToken(value: string): boolean {
  if (/^\d{10,13}$/.test(value)) return true;
  return value.length >= 16 && /\d/.test(value) && /^[A-Za-z0-9+/=_.-]+$/.test(value);
}

export function isIdName(key: string): boolean {
  return /(^|[-_.])ids?$|[a-z0-9]I[dD]s?$/.test(key);
}

/** Letters and digits only: `noteId`, `note.id` and `note_id` are one name. */
export function plainName(name: string): string {
  return name.normalize('NFD').replace(/[^A-Za-z0-9]/g, '').toLowerCase();
}

export function similarNames(a: string, b: string): boolean {
  const [x, y] = [plainName(a), plainName(b)];
  if (x.length < 2 || y.length < 2) return x !== '' && x === y;
  return x.includes(y) || y.includes(x);
}

/** A value the page makes up on every load. The clock gives itself away by its
 * closeness to the server's; a UUID could also name something real, so it
 * takes a field that says what it is for. */
export function generatedKind(value: string, key: string, serverDate: string | undefined): GeneratedKind | undefined {
  if (UUID.test(value)) return DEDUP_KEY.test(key) ? 'uuid' : undefined;
  if (serverDate === undefined) return undefined;
  const server = Date.parse(serverDate);
  if (/^\d{4}-\d\d-\d\d$/.test(value)) return Math.abs(Date.parse(value) + 43_200_000 - server) <= 100_000_000 ? 'date' : undefined;
  const kind = /^\d{13}$/.test(value) ? 'ms' : /^\d{10}$/.test(value) ? 's' : /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ? 'iso' : undefined;
  if (!kind) return undefined;
  const t = kind === 'iso' ? Date.parse(value) : Number(value) * (kind === 's' ? 1000 : 1);
  return Math.abs(t - server) < 600_000 ? kind : undefined;
}

/** Why a value nobody could trace must not be written down and sent again, or undefined. */
export function constantProblem(value: string, key: string): string | undefined {
  if (looksLikeToken(value) && ONE_TIME.test(key)) return 'a signature or captcha answer is good for one request, and the page makes it in script';
  if (looksLikeToken(value) && /idempot/i.test(key)) return 'a one-time key the page makes in a way of its own; sent again, the site ignores the write';
  if (isFixedCredential(value, key)) return 'a credential no earlier response gave, and the recipe is a file: declare it as a secret param of the flow and link again';
  return undefined;
}

export function isFixedCredential(value: string, key: string): boolean {
  return value.length >= 3 && CREDENTIAL_NAME.test(key) && !/^(true|false|null|undefined|none)$/i.test(value) && !/^\{\{[^}]*\}\}$/.test(value);
}
