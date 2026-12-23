// The accessibility tree carries what a secret field contains, typed by the
// agent, by a person or filled in by the browser. It is masked right after a
// snapshot, before anything is stored, compared or printed.

import type { Page } from 'playwright-core';
import type { AriaNode } from '../core/types.ts';
import { heldSecrets } from './secret-fields.ts';
import { MASK } from '../security/redact.ts';

/** Shorter words are masked where they stand, but not everywhere else: a page
 * that preloads «the» in a password field would blank half of every output. A
 * short code has digits, and is worth it. */
function worthRegistering(value: string): boolean {
  return value.length >= 6 || (value.length >= 4 && /\d/.test(value));
}

export async function maskPasswords(page: Page, tree: AriaNode[], register: (value: string) => void): Promise<void> {
  const values = await heldSecrets(page);
  if (values.length === 0) return;
  for (const v of values) if (worthRegistering(v)) register(v);
  const trimmed = new Set(values.map((v) => v.trim()));
  const walk = (node: AriaNode): void => {
    if (node.role === 'textbox' && node.text !== undefined && trimmed.has(node.text.trim())) node.text = MASK;
    for (const c of node.children ?? []) if (typeof c !== 'string') walk(c);
  };
  tree.forEach(walk);
}
