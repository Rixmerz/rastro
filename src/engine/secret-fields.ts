// Which fields of a page hold a secret, and what they hold now. A server can
// send a form with the password already in it, and a one-time code is typed in
// a plain text box: neither is known to be secret unless the field is looked at.

import type { Page } from 'playwright-core';

/**
 * Runs in the page: the value of each field that holds a secret, null for the
 * others. Strict on purpose: `code` or `session` name plenty of harmless
 * fields, and what is taken for a secret disappears from every output.
 */
export function secretValues(els: Element | Element[]): (string | null)[] {
  const AUTOCOMPLETE = /\b(?:current-password|new-password|one-time-code|cc-number|cc-csc)\b/;
  const NAME = /(?:^|[^a-z])(?:password|passwd|pwd|passcode|otp|totp|cvv|cvc|pin|secret)(?:$|[^a-z])/;
  const words = (s: string | null): string => (s ?? '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return (Array.isArray(els) ? els : [els]).map((el) => {
    const secret =
      (el.getAttribute('type') ?? '').toLowerCase() === 'password' ||
      AUTOCOMPLETE.test(el.getAttribute('autocomplete') ?? '') ||
      NAME.test(words(el.getAttribute('name'))) ||
      NAME.test(words(el.id));
    return secret ? String((el as HTMLInputElement).value ?? '') : null;
  });
}

const FIELDS = 'input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button])';
/** A frame that is busy or on its way out does not hold up the command. */
const FRAME_MS = 1000;

/** What the secret fields of every frame hold right now. */
export async function heldSecrets(page: Page): Promise<string[]> {
  const found = await Promise.all(
    page.frames().map((frame) => {
      let timer: NodeJS.Timeout | undefined;
      const gaveUp = new Promise<(string | null)[]>((resolve) => (timer = setTimeout(() => resolve([]), FRAME_MS)));
      const read = frame.locator(FIELDS).evaluateAll(secretValues).catch(() => []);
      return Promise.race([read, gaveUp]).finally(() => clearTimeout(timer));
    }),
  );
  return found.flat().filter((v): v is string => v !== null && v !== '');
}
