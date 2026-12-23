// What a flood refuses to press by name, and what it types into a form.
// Pure, so every rule here is unit-tested without a browser.

import { dangerInName } from './danger.ts';

export interface DenyRules {
  /** Extra name patterns (case-insensitive substrings) never activated. */
  skip: string[];
  /** Name substrings pressed whatever they say. */
  include: string[];
}

export function isIncluded(name: string, rules: Pick<DenyRules, 'include'>): boolean {
  const lower = name.toLowerCase();
  return rules.include.some((s) => s !== '' && lower.includes(s.toLowerCase()));
}

/** Returns why an element must not be activated, or undefined. */
export function denyReason(name: string, rules: DenyRules): string | undefined {
  const lower = name.toLowerCase();
  if (isIncluded(name, rules)) return undefined;
  if (rules.skip.some((s) => s !== '' && lower.includes(s.toLowerCase()))) return 'skip';
  if (dangerInName(name) !== undefined) return 'denylist';
  return undefined;
}

/** Neutral values by input type. Never a secret: password fields are left
 * empty by the worker. */
export function fillerFor(inputType: string | undefined, name: string): string {
  const type = (inputType ?? 'text').toLowerCase();
  if (type === 'email' || /e-?mail|correo/i.test(name)) return 'flood@example.test';
  if (type === 'number' || type === 'range') return '1';
  if (type === 'tel' || /phone|tel[eé]fono/i.test(name)) return '5550100';
  if (type === 'url') return 'https://example.test';
  if (type === 'date') return '2026-01-01';
  if (type === 'time') return '12:00';
  if (type === 'datetime-local') return '2026-01-01T12:00';
  if (type === 'month') return '2026-01';
  if (type === 'week') return '2026-W01';
  if (type === 'color') return '#336699';
  if (type === 'search' || /search|buscar/i.test(name)) return 'test';
  return 'flood';
}
