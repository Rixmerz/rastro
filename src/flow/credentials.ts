// Which fields hold a credential, judged by what they are called: the check
// for flows made from something that no longer says what type a field had (a
// DevTools recording, an action of the trace).

import type { LocatorBundle } from '../core/types.ts';

const CREDENTIAL_WORDS =
  /passw|passphrase|passcode|\bpass\b|\bpwd\b|contrasen|\bclave\b|senha|\bpin\b|\botp\b|\btotp\b|\b2fa\b|\bmfa\b|\bcvv\b|\bcvc\b|secret|api ?key|\btoken\b|one time code|verification code|security code|type password/;

/** Letters only, without accents, words split at case changes and punctuation. */
export function plainWords(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function isCredentialField(target: LocatorBundle): boolean {
  if (target.inputType?.toLowerCase() === 'password') return true;
  const { name, label, placeholder, id, testId, css, text } = target;
  return [name, label, placeholder, id, testId, css, text].some((t) => t !== undefined && CREDENTIAL_WORDS.test(plainWords(t)));
}
