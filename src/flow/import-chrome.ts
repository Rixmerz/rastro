// Converts a Chrome DevTools Recorder export into a Flow. The recording is
// untrusted external input, so its shape is validated with zod before any of
// it is used.

import { z } from 'zod';
import type { Expect, Flow, FlowStep, Target } from './format.ts';
import { ParamNames, addressWithParams, paramNameFrom, parseFlow, stringifyFlow } from './format.ts';
import { isCredentialField } from './credentials.ts';

const assertedEventSchema = z
  .object({
    type: z.string().optional(),
    url: z.string().optional(),
  })
  .loose();

const chromeStepSchema = z
  .object({
    type: z.string(),
    url: z.string().optional(),
    selectors: z.array(z.array(z.string())).optional(),
    value: z.string().optional(),
    key: z.string().optional(),
    frame: z.array(z.number()).optional(),
    button: z.string().optional(),
    assertedEvents: z.array(assertedEventSchema).optional(),
  })
  .loose();

const chromeRecordingSchema = z
  .object({
    title: z.string().optional(),
    steps: z.array(chromeStepSchema),
  })
  .loose();

type ChromeStep = z.infer<typeof chromeStepSchema>;

/**
 * Builds a locator bundle from a Chrome Recorder `selectors` array: each
 * inner array is one alternative selector, itself a pierce chain from
 * outermost to innermost when it targets shadow DOM.
 */
export function selectorsToTarget(selectors: string[][]): Target {
  const target: Target = {};

  for (const chain of selectors) {
    if (chain.length === 0) continue;
    const first = chain[0]!;
    const last = chain[chain.length - 1]!;

    if (first.startsWith('aria/')) {
      const body = first.slice('aria/'.length);
      const roleMatch = /^(.*)\[role="([^"]+)"\]$/.exec(body);
      if (roleMatch) {
        if (target.name === undefined) target.name = roleMatch[1];
        if (target.role === undefined) target.role = roleMatch[2];
      } else if (target.name === undefined) {
        target.name = body;
      }
      continue;
    }

    if (first.startsWith('text/')) {
      if (target.text === undefined) target.text = first.slice('text/'.length);
      continue;
    }

    if (first.startsWith('xpath/')) continue; // ignored per spec

    if (first.startsWith('pierce/')) {
      if (target.css === undefined) {
        target.css = chain.length > 1 ? last : first.slice('pierce/'.length);
      }
      continue;
    }

    // Plain CSS chain: a multi-element chain pierces shadow DOM, so only the
    // deepest (last) segment is a usable selector on its own.
    if (target.css === undefined) {
      target.css = last;
      if (target.id === undefined && /^#[a-zA-Z][\w-]*$/.test(last)) {
        target.id = last.slice(1);
      }
    }
  }

  return target;
}

function textFromSelectors(selectors: string[][]): string | undefined {
  const target = selectorsToTarget(selectors);
  return target.text ?? target.name;
}

/**
 * A step's `assertedEvents` describe what the action caused, mirroring the
 * `expect` derived from a recorded action's effects elsewhere in the format.
 */
function applyAssertedUrl(raw: ChromeStep, steps: FlowStep[]): void {
  const navigation = (raw.assertedEvents ?? []).find((event) => event.type === 'navigation' && event.url !== undefined);
  if (!navigation?.url) return;
  const last = steps[steps.length - 1];
  if (!last) return;

  let pathname: string;
  try {
    pathname = new URL(navigation.url).pathname;
  } catch {
    pathname = navigation.url;
  }
  const withExpect = last as { expect?: Expect };
  withExpect.expect = { ...withExpect.expect, url: pathname };
}

/** A dropdown says so in its selector (`form > select`). A `combobox` role can also be a text field: there `fill` finds out when it runs. */
function isDropdown(target: Target): boolean {
  return /(?:^|[\s>])select(?![\w-])[^\s>]*$/i.test(target.css ?? '');
}

export interface ChromeImport {
  flow: Flow;
  /** Type of each recorded step that has no equivalent here. */
  skipped: string[];
}

export function importChromeRecording(json: unknown): ChromeImport {
  const parsed = chromeRecordingSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`invalid Chrome recording: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
  }
  const recording = parsed.data;

  const steps: FlowStep[] = [];
  const names = new ParamNames();
  const skipped: string[] = [];
  let stepIndex = 0;
  let sawNavigate = false;

  const push = (step: FlowStep): void => {
    step.id = `s${++stepIndex}`;
    steps.push(step);
  };

  for (const raw of recording.steps) {
    const before = steps.length;

    // A frame comes as a position among frames, and the button is not kept by any step: replaying without either would press something else.
    const foreign = raw.frame !== undefined && raw.frame.length > 0 ? 'in a frame' : raw.button !== undefined && raw.button !== 'primary' ? `with the ${raw.button} button` : undefined;
    if (foreign !== undefined) {
      skipped.push(`${raw.type} ${foreign}`);
      continue;
    }

    switch (raw.type) {
      case 'navigate': {
        if (raw.url) {
          const url = addressWithParams(raw.url, names);
          push(sawNavigate ? { goto: url } : { open: url });
        }
        sawNavigate = true;
        break;
      }
      case 'click':
        if (raw.selectors) push({ click: selectorsToTarget(raw.selectors) });
        break;
      case 'doubleClick':
        if (raw.selectors) push({ dblclick: selectorsToTarget(raw.selectors) });
        break;
      case 'hover':
        if (raw.selectors) push({ hover: selectorsToTarget(raw.selectors) });
        break;
      case 'change':
        if (raw.selectors && raw.value !== undefined) {
          const target = selectorsToTarget(raw.selectors);
          // DevTools exports a password in clear text: it becomes a parameter, never a value in the file.
          const value = isCredentialField(target)
            ? names.claim(paramNameFrom(target.label ?? target.name ?? target.id ?? /name=["']?([\w-]+)/.exec(target.css ?? '')?.[1]), 'secret', target.css ?? target.name ?? '', { secret: true })
            : raw.value;
          push(isDropdown(target) ? { select: target, value, by: 'value' } : { fill: target, value });
        }
        break;
      case 'keyDown':
        if (raw.key) push({ press: raw.key });
        break;
      case 'keyUp':
      case 'setViewport':
        break; // half of a key press, and the size of somebody's window
      case 'waitForElement': {
        // ponytail: skipped (no step emitted) when the selectors carry no
        // aria/text signal — a css-only waitForElement has nothing to wait on
        // in Playwright's expect(...).toBeVisible() sense.
        const text = raw.selectors ? textFromSelectors(raw.selectors) : undefined;
        if (text) push({ wait: { text } });
        break;
      }
      default:
        break;
    }

    if (steps.length > before) applyAssertedUrl(raw, steps);
    else if (raw.type !== 'keyUp' && raw.type !== 'setViewport') skipped.push(raw.type);
  }

  const flow: Flow = { name: recording.title ?? 'imported flow', steps };
  if (Object.keys(names.params).length > 0) flow.params = names.params;
  // Re-validate through the same schema parseFlow uses, via its public API.
  return { flow: parseFlow(stringifyFlow(flow)), skipped };
}
