// What an action made the page say: strings of the after tree that the before tree did not have.
type Node = { role?: string; name?: string; text?: string; children?: (Node | string)[] } | string;
const RANK: Record<string, number> = { alert: 0, alertdialog: 0, status: 1, dialog: 1, log: 1, heading: 2 };
const SKIP = new Set(['button', 'link', 'textbox', 'checkbox', 'radio', 'menuitem', 'option', 'tab']);
function strings(nodes: Node[], rank: number, out: Map<string, number>): void {
  for (const n of nodes) {
    if (typeof n === 'string') { const s = n.replace(/\s+/g, ' ').trim(); if (s) out.set(s, Math.min(rank, out.get(s) ?? 9)); continue; }
    if (SKIP.has(n.role ?? '')) continue;
    const r = Math.min(rank, RANK[n.role ?? ''] ?? 9);
    if (n.name) out.set(n.name.replace(/\s+/g, ' ').trim(), Math.min(r, out.get(n.name) ?? 9));
    strings([...(n.text ? [n.text] : []), ...(n.children ?? [])], r, out);
  }
}
export function newText(before: unknown, after: unknown, limit = 2): string {
  const a = new Map<string, number>(); const b = new Map<string, number>();
  strings(before as Node[], 9, a); strings(after as Node[], 9, b);
  const fresh = [...b].filter(([s]) => !a.has(s)).sort((x, y) => x[1] - y[1]).map(([s]) => s);
  if (fresh.length === 0) return '';
  const shown = fresh.slice(0, limit).map((s) => `«${s.length > 80 ? s.slice(0, 79) + '…' : s}»`).join(' ');
  return `says ${shown}${fresh.length > limit ? ` +${fresh.length - limit}` : ''}`;
}
