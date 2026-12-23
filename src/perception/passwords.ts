// The accessibility tree carries what a password field contains, typed by the
// agent, by a person or filled in by the browser. It is masked right after a
// snapshot, before anything is stored, compared or printed.

import type { Page } from 'playwright-core';
import type { AriaNode } from '../core/types.ts';
import { MASK } from '../security/redact.ts';

/** Shorter values are masked where they stand, but not everywhere else: a page
 * that preloads «the» in a password field would blank half of every output. */
const MIN_REGISTERED = 6;

export async function maskPasswords(page: Page, tree: AriaNode[], register: (value: string) => void): Promise<void> {
  const perFrame = await Promise.all(
    page.frames().map((f) =>
      f
        .evaluate(() => {
          const values: string[] = [];
          const visit = (root: Document | ShadowRoot): void => {
            for (const el of Array.from(root.querySelectorAll('*'))) {
              if (el.shadowRoot) visit(el.shadowRoot);
              if (el instanceof HTMLInputElement && el.type === 'password' && el.value !== '') values.push(el.value);
            }
          };
          visit(document);
          return values;
        })
        .catch(() => [] as string[]),
    ),
  );
  const values = new Set(perFrame.flat());
  if (values.size === 0) return;
  for (const v of values) if (v.length >= MIN_REGISTERED) register(v);
  const trimmed = new Set([...values].map((v) => v.trim()));
  const walk = (node: AriaNode): void => {
    if (node.role === 'textbox' && node.text !== undefined && trimmed.has(node.text.trim())) node.text = MASK;
    for (const c of node.children ?? []) if (typeof c !== 'string') walk(c);
  };
  tree.forEach(walk);
}
