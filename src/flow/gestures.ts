// Turns the raw gestures of a recording into the steps a person would have
// written. Pure: works on finished action records.

import type { ActionRecord, RequestRecord } from '../core/types.ts';

export interface GestureNote {
  /** `UIEvent.detail` of a click: 2 is the second of a quick pair. */
  detail?: number;
}

const sameTarget = (a: ActionRecord, b: ActionRecord): boolean => a.tabId === b.tabId && a.target?.css === b.target?.css && a.target?.frame === b.target?.frame;

/**
 * A double click reaches the page as click, click, dblclick: one step, with
 * the effects of the three. In a longer burst (a «+» pressed five times) each
 * click stands for itself. And a paragraph typed into a text area is one
 * `fill`, not a `fill` and an Enter per line.
 */
export function mergeGestures(
  actions: ActionRecord[],
  attributed: Map<number, RequestRecord[]>,
  notes: Map<number, GestureNote>,
): { actions: ActionRecord[]; attributed: Map<number, RequestRecord[]> } {
  const requests = new Map(attributed);
  const of = (a: ActionRecord): RequestRecord[] => requests.get(a.id) ?? [];
  const detail = (a: ActionRecord | undefined): number | undefined => (a?.kind === 'click' ? notes.get(a.id)?.detail : undefined);

  const out: ActionRecord[] = [];
  for (let i = 0; i < actions.length; i++) {
    const action = actions[i]!;

    if (action.kind === 'dblclick') {
      const second = out.at(-1);
      const first = out.at(-2);
      const next = actions[i + 1];
      const burst = (detail(next) ?? 0) > 2 || (detail(second) ?? 0) > 2;
      if (burst && second && sameTarget(second, action)) {
        requests.set(second.id, [...of(second), ...of(action)]);
        if (action.urlAfter !== undefined) out[out.length - 1] = { ...second, urlAfter: action.urlAfter };
        continue;
      }
      if (first && second && detail(first) === 1 && detail(second) === 2 && sameTarget(first, action) && sameTarget(second, action)) {
        out.splice(-2);
        requests.set(action.id, [...of(first), ...of(second), ...of(action)]);
        out.push({ ...action, urlBefore: first.urlBefore });
        continue;
      }
    }

    if (action.kind === 'fill') {
      const enter = out.at(-1);
      const before = out.at(-2);
      const lineBreak =
        enter?.kind === 'press' && enter.value === 'Enter' && before?.kind === 'fill' && !action.secret &&
        sameTarget(enter, action) && sameTarget(before, action) && (action.value ?? '').startsWith(`${before.value ?? ''}\n`);
      if (lineBreak && of(enter).length === 0 && enter.urlAfter === enter.urlBefore) out.splice(-2);
      // The same field written again with nothing in between.
      else if (enter?.kind === 'fill' && sameTarget(enter, action) && of(enter).length === 0) out.splice(-1);
    }

    out.push(action);
  }
  return { actions: out, attributed: requests };
}
