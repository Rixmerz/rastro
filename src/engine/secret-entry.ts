// Typing a stored secret: into the very element that was checked, and only
// when the document that owns it belongs to a site the secret is for.

import type { ElementHandle, Frame, Locator } from 'playwright-core';
import type { Policy } from '../security/policy.ts';
import { assertSecretFor, type VaultUse } from '../security/secret-use.ts';

/** The address that answers for a frame: one written by its parent
 * (`about:blank`, `srcdoc`) is the parent's. Undefined when nobody does. */
function siteOf(frame: Frame | null): string | undefined {
  for (let f = frame; f !== null; f = f.parentFrame()) {
    const url = f.url();
    if (url !== '' && !url.startsWith('about:')) return /^https?:/.test(url) ? url : undefined;
  }
  return undefined;
}

export interface SecretEntry {
  kind: 'fill' | 'type' | 'select';
  value: string;
  uses: VaultUse[];
}

/** Returns what the person should know about how the secrets are kept. */
export async function enterSecret(locator: Locator, entry: SecretEntry, policy: Policy, limits: { timeout: number; signal?: AbortSignal }): Promise<string[]> {
  // The element and not the locator: if its page is swapped for another one
  // after the check, the element is gone and nothing is typed.
  const handle = (await locator.elementHandle(limits)) as ElementHandle<Element>;
  try {
    const site = siteOf(await handle.ownerFrame());
    const notes = entry.uses.flatMap((use) => assertSecretFor(use, site, policy) ?? []);
    if (entry.kind === 'fill') await handle.fill(entry.value, limits);
    else if (entry.kind === 'select') await handle.selectOption(entry.value, limits);
    // One key at a time, each taking the focus back first: keys go to whatever
    // has it, and a frame of another site could have grabbed it half-way.
    else for (const char of entry.value) await handle.type(char, limits);
    return notes;
  } finally {
    await handle.dispose().catch(() => undefined);
  }
}
