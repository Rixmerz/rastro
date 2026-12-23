// Implements the six RPC methods engine.ts stubs out: human capture
// (recordStart/recordStop) and the flow file operations (flowSave/flowRun/
// flowExport/flowImport). Human capture drives the same `runAction` pipeline
// as agent actions and flow steps, just with `source: 'human'` and a
// pre-resolved locator bundle from the in-page capture script instead of a
// `ref`.

import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { writePrivateFile } from '../core/files.ts';
import { ensurePrivateDir } from '../core/paths.ts';
import { basename } from 'node:path';
import { z } from 'zod';
import type { Frame, Page } from 'playwright-core';
import type { ActionRecord, LocatorBundle, RequestRecord, RpcResult } from '../core/types.ts';
import { RastroError } from '../core/types.ts';
import { actionsToFlow, parseFlow, stringifyFlow, type Flow, type FlowStep } from '../flow/format.ts';
import { flowToPlaywright } from '../flow/export-playwright.ts';
import { importChromeRecording } from '../flow/import-chrome.ts';
import { installRastroCapture } from '../flow/capture-script.ts';
import { runFlow, type FlowRunnerCore } from '../flow/runner.ts';
import { contentHash, markVerified } from '../routines/state.ts';
import { recipeFileHosts, recipePathFor } from '../link/recipe.ts';
import { formatOutputs } from '../routines/result.ts';
import { resolveRunValues } from '../routines/params.ts';
import type { EngineCore } from './engine.ts';
import { checkRecipe } from './link-run.ts';

const RecordStartSchema = z.object({
  url: z.string().optional(),
  continue: z.string().optional(),
  at: z.number().optional(),
});
const RecordStopSchema = z.object({ save: z.string().optional() });
const FlowSaveSchema = z.object({
  file: z.string(),
  from: z.number().optional(),
  to: z.number().optional(),
  name: z.string().optional(),
});
const FlowRunSchema = z.object({
  file: z.string(),
  from: z.number().optional(),
  params: z.record(z.string(), z.string()).optional(),
});
const FlowExportSchema = z.object({ file: z.string(), out: z.string().optional(), format: z.literal('playwright') });
const FlowImportSchema = z.object({ file: z.string(), out: z.string() });

function parse<T>(schema: z.ZodType<T>, params: Record<string, unknown>): T {
  const result = schema.safeParse(params);
  if (!result.success) throw new RastroError(`invalid params: ${result.error.message}`);
  return result.data;
}

/** Renumbers a step list's `id`s sequentially, used when combining a
 * continued flow's untouched prefix with newly captured steps. */
function renumberSteps(steps: FlowStep[]): FlowStep[] {
  return steps.map((step, i) => ({ ...step, id: `s${i + 1}` }));
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

/** Depth-first search for the first `open`/`goto` step's host, used to size
 * the write-guard allowlist when auto-launching a session that has no
 * `url` of its own to go by (a `continue`d recording). */
function firstNavigationHost(steps: FlowStep[]): string | undefined {
  for (const step of steps) {
    const raw = step as unknown as Record<string, unknown>;
    if (typeof raw['open'] === 'string') return hostOf(raw['open']);
    if (typeof raw['goto'] === 'string') return hostOf(raw['goto']);
    for (const branch of ['then', 'else'] as const) {
      if (Array.isArray(raw[branch])) {
        const host = firstNavigationHost(raw[branch] as FlowStep[]);
        if (host) return host;
      }
    }
  }
  return undefined;
}

function attributedByAction(core: FlowRunnerCore, actions: ActionRecord[]): Map<number, RequestRecord[]> {
  const map = new Map<number, RequestRecord[]>();
  for (const action of actions) map.set(action.id, core.store.requests({ actionId: action.id }));
  return map;
}

interface CapturedEvent {
  kind: string;
  bundle: LocatorBundle;
  value?: string;
  isPassword: boolean;
  ts: number;
}

/** Whether the page can reach into this frame, asked from the page's side: a
 * frame it can script is as trustworthy as the page itself. A frame's own URL
 * proves nothing (a sandboxed one keeps it and is still foreign). */
async function pageReaches(frame: Frame): Promise<boolean> {
  try {
    if (frame.parentFrame() !== frame.page().mainFrame()) return false;
    return await (await frame.frameElement()).evaluate((el) => (el as HTMLIFrameElement).contentDocument !== null);
  } catch {
    return false;
  }
}

/** Overwriting someone's edits leaves them no way back: the previous text stays next to the new one. */
export function keepPrevious(file: string, next: string): string | undefined {
  if (!existsSync(file) || readFileSync(file, 'utf8') === next) return undefined;
  writePrivateFile(`${file}.bak`, readFileSync(file), { replace: true });
  return `the previous version is in ${file}.bak`;
}

const CAPTURE_KIND_MAP: Record<string, ActionRecord['kind']> = {
  click: 'click',
  select: 'select',
  check: 'check',
  uncheck: 'uncheck',
  fill: 'fill',
  press: 'press',
  submit: 'submit',
  upload: 'upload',
};

export class FlowController {
  private readonly core: EngineCore;
  private bindingInstalled = false;
  private capturing = false;
  private captureQueue: Promise<void> = Promise.resolve();
  private recordedIds: number[] = [];
  private framed = 0;
  private continuedFlow: Flow | undefined;
  private continuedSteps: FlowStep[] = [];

  private lastHumanActionId: number | undefined;

  constructor(core: EngineCore) {
    this.core = core;
  }

  // --- human capture -----------------------------------------------------

  async recordStart(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(RecordStartSchema, rawParams);
    const headed = process.env.RASTRO_RECORD_HEADLESS !== '1';

    this.continuedFlow = undefined;
    this.continuedSteps = [];
    if (params.continue) {
      this.continuedFlow = parseFlow(readFileSync(params.continue, 'utf8'));
      const at = params.at ?? this.continuedFlow.steps.length + 1;
      this.continuedSteps = this.continuedFlow.steps.slice(0, Math.max(0, at - 1));
    }

    if (!this.core.session) {
      // Recording is an intentional, human-driven session: allow writes to
      // the host being recorded, the same reasoning as the flow runner's
      // auto-launch (see runner.ts). The host comes from `url` when given,
      // else from the continued flow's own first navigation.
      const host = params.url ? hostOf(params.url) : firstNavigationHost(this.continuedSteps);
      await this.core.open({ headed, allowWrite: host ? [host] : [], implied: true });
    } else if (headed) {
      // A session opened earlier is headless, and a human cannot drive what
      // they cannot see. Switching costs a relaunch (headed is a property of
      // the browser process), so ask for it explicitly and pass nothing else:
      // the existing allowlist and dialog policy must survive.
      await this.core.open({ headed });
    }

    this.recordedIds = [];
    this.framed = 0;
    this.lastHumanActionId = undefined;
    // Whoever is recording sees the question and answers it; without a window
    // nobody can, and the session's own policy does.
    this.core.session!.personAnswers = headed;
    if (params.url) {
      // The initial navigation is "the first action recorded after start"
      // (recordStop's contract): a flow saved from this session needs it to
      // be able to open the page on its own when run standalone later.
      const openRes = await this.core.open({ url: params.url });
      const openId = (openRes.data as { action: number } | null)?.action;
      if (openId !== undefined) this.recordedIds.push(openId);
    }

    if (this.continuedSteps.length > 0) {
      const result = await runFlow({ core: this.core }, { ...this.continuedFlow!, steps: this.continuedSteps }, {});
      if (!result.ok) throw new RastroError(`continue failed: ${result.reason ?? 'unknown error'}`, 'fix the flow before continuing');
      // A prefix `fill` step leaves the field focused without blurring it;
      // left alone, that field fires its `change` event whenever the human
      // driver next moves focus — after capturing has started — and gets
      // mis-recorded as a human edit nobody made. Flush it now, before
      // capture is listening.
      await this.core
        .ensureAlive()
        .then((page) => page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur()))
        .catch(() => {});
    }

    await this.installCapture();
    this.capturing = true;
    return { text: 'recording started', data: null };
  }

  async recordStop(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(RecordStopSchema, rawParams);
    // Drain first: gestures made before the stop are still queued behind a quiet-wait.
    await this.captureQueue;
    this.capturing = false;
    if (this.core.session) this.core.session.personAnswers = false;

    const actions = this.recordedIds
      .map((id) => this.core.store.getAction(id))
      .filter((a): a is ActionRecord => a !== null);
    const name = this.continuedFlow?.name ?? 'recorded';
    const captured = actionsToFlow(name, actions, attributedByAction(this.core, actions));

    const steps = renumberSteps([...this.continuedSteps, ...captured.steps]);
    const mergedParams = { ...(this.continuedFlow?.params ?? {}), ...(captured.params ?? {}) };
    const flow: Flow = { name, steps };
    // Continuing a routine must not strip the manifest that makes it one.
    if (this.continuedFlow?.tool) flow.tool = this.continuedFlow.tool;
    if (Object.keys(mergedParams).length > 0) flow.params = mergedParams;

    let savedPath: string | undefined;
    if (params.save) {
      ensurePrivateDir(dirname(params.save));
      writePrivateFile(params.save, stringifyFlow(flow), { replace: true });
      savedPath = params.save;
    }

    const stepCount = captured.steps.length;
    this.recordedIds = [];
    this.continuedFlow = undefined;
    this.continuedSteps = [];

    const text = `recorded ${stepCount} steps` + (this.framed > 0 ? `\nwarning: ${this.framed} gestures inside an iframe were NOT recorded: the flow is incomplete` : '') + (savedPath ? `\nsaved to ${savedPath}` : '');
    return { text, data: { steps: stepCount, file: savedPath ?? null } };
  }

  private async installCapture(): Promise<void> {
    const session = this.core.session;
    if (!session) return;

    if (!this.bindingInstalled) {
      // S9: a hostile cross-origin iframe can call an exposed binding too;
      // only trust gestures reported from the page's own top-level frame.
      await session.context.exposeBinding('__rastroCapture', (source, event: unknown) => {
        const captured = event as CapturedEvent;
        const inFrame = source.frame !== source.page.mainFrame();
        const trusted = inFrame ? pageReaches(source.frame) : Promise.resolve(true);
        if (inFrame) captured.bundle.frame = source.frame.url();
        // When the gesture happened, on the session clock. The page's clock and
        // this one are the same machine's; a lag that makes no sense (a remote
        // browser) falls back to the arrival.
        const lag = Date.now() - captured.ts;
        const at = this.core.now() - (lag >= 0 && lag < 10_000 ? lag : 0);
        // Capture events are serialized through this queue in arrival order
        // (each `.then()` waits for the previous handler, including its full
        // `runAction` call), so `handleCaptureEvent` sees them one at a time.
        this.captureQueue = this.captureQueue.then(async () => {
          if (await trusted) await this.handleCaptureEvent(captured, source.page, at);
          else this.framed += 1;
        }).catch(() => {});
      });
      await session.context.addInitScript(installRastroCapture);
      // R15: `addInitScript` can lose the race with a popup's very first
      // navigation (the same CDP-attach timing gap noted for the recorder),
      // leaving a freshly opened tab without a working listener even though
      // `installCapture`'s own per-tab loop below only ever covers tabs that
      // already existed. Reapply on every navigation of every tab opened
      // from here on — safe to repeat, since `installRastroCapture` re-arms
      // (tears down and re-adds) rather than skipping when already run.
      session.context.on('page', (page) => {
        const install = (): void => {
          void page.evaluate(installRastroCapture).catch(() => {});
        };
        install();
        page.on('domcontentloaded', install);
      });
      this.bindingInstalled = true;
    }

    for (const tab of session.allTabs()) {
      for (const frame of tab.page.frames()) await frame.evaluate(installRastroCapture).catch(() => {});
    }
  }

  private async handleCaptureEvent(event: CapturedEvent, sourcePage: Page, at: number): Promise<void> {
    if (!this.capturing) return;
    const kind = CAPTURE_KIND_MAP[event.kind];
    if (!kind) return;

    const targetName =
      event.bundle.label ?? event.bundle.name ?? event.bundle.text ?? event.bundle.placeholder ?? event.bundle.testId ?? '';

    // S9: never trust the page's own `isPassword` flag to decide masking —
    // recheck against the resolved bundle's `inputType`, which the capture
    // script derives from the element's actual `type` attribute.
    const secret = event.bundle.inputType === 'password';

    // R15: record the gesture against the tab it actually came from, not
    // whatever tab happens to be "active" (e.g. a popup opened mid-flow).
    const session = this.core.session;
    const tabId = session?.tabIdForPage(sourcePage);
    const previousActiveTabId = session?.activeTabId;
    if (session && tabId !== undefined && tabId !== session.activeTabId) session.activeTabId = tabId;

    const prevActionId = this.lastHumanActionId;
    let result: RpcResult;
    try {
      result = await this.core.runAction({
        kind,
        source: 'human',
        target: event.bundle,
        targetName,
        value: event.value,
        secret,
        perform: async () => {},
      });
    } finally {
      if (session && previousActiveTabId !== undefined) session.activeTabId = previousActiveTabId;
    }

    const id = (result.data as { action: number } | null)?.action;
    if (id === undefined) return;
    this.recordedIds.push(id);

    // R4: a new capture event closes the previous human action's window
    // immediately. `action.t0` reflects when this queue *got around* to
    // starting the action's `runAction` call, which can be seconds after
    // the gesture actually happened on the page if an earlier action's
    // quiet-wait was still running (a fast fill-then-click lands both
    // events' DOM notifications before the fill's own window closes). The
    // page's own clock (`event.ts`) does not have that lag, so it's used
    // to recover each event's real arrival order and reassign anything
    // that happened at or after this event away from the previous action.
    this.core.store.updateAction(id, { t0: at });
    if (prevActionId !== undefined) this.closePreviousWindow(prevActionId, id, at);
    this.lastHumanActionId = id;
  }

  /** Reassigns anything still attributed to `fromId` that happened at or
   * after `cutoff` to `toId` instead — the effect of ending `fromId`'s
   * window right when the next human gesture arrived. */
  private closePreviousWindow(fromId: number, toId: number, cutoff: number): void {
    for (const req of this.core.store.requests({ actionId: fromId })) {
      if (req.t >= cutoff) this.core.store.setRequestAttribution(req.id, toId, 'attributed');
    }
    for (const ev of this.core.store.events({ actionId: fromId })) {
      if (ev.t >= cutoff) this.core.store.setEventAttribution([ev.id], toId, 'attributed');
    }

    // A navigation is a fact recorded on the action itself (`urlAfter`), not
    // an event in the store: `fromId`'s `runAction` call didn't read the
    // page's URL until its own (overlapped) quiet-wait resolved, by which
    // point the click had already navigated — so it wrongly carries that
    // navigation as its own, while `toId` (whose "before" snapshot already
    // saw the post-navigation URL, since it started even later) shows no
    // change at all. Move the transition to the action that actually caused
    // it.
    const from = this.core.store.getAction(fromId);
    const to = this.core.store.getAction(toId);
    if (from?.urlAfter !== undefined && from.urlAfter !== from.urlBefore && to && to.urlBefore === to.urlAfter) {
      this.core.store.updateAction(fromId, { urlAfter: from.urlBefore });
      this.core.store.updateAction(toId, { urlBefore: from.urlBefore, urlAfter: from.urlAfter });
    }
  }

  // --- flow file operations ------------------------------------------------

  async flowSave(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(FlowSaveSchema, rawParams);
    const actions = this.core.store.actions({ from: params.from, to: params.to });
    const name = params.name ?? basename(params.file).replace(/\.ya?ml$/i, '');
    const flow = actionsToFlow(name, actions, attributedByAction(this.core, actions));
    ensurePrivateDir(dirname(params.file));
    const kept = keepPrevious(params.file, stringifyFlow(flow));
    writePrivateFile(params.file, stringifyFlow(flow), { replace: true });
    return { text: `saved ${flow.steps.length} steps to ${params.file}${kept ? `\n${kept}` : ''}`, data: { file: params.file, steps: flow.steps.length } };
  }

  async flowRun(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(FlowRunSchema, rawParams);
    const text = readFileSync(params.file, 'utf8');
    const flow = parseFlow(text);
    const opts: { from?: number; params?: Record<string, string> } = {};
    if (params.from !== undefined) opts.from = params.from;
    if (params.params !== undefined) opts.params = params.params;
    const first = (this.core.store.lastAction()?.id ?? 0) + 1;
    const result = await runFlow({ core: this.core }, flow, opts);
    const finished = this.core.now();
    // A whole run of these exact bytes is what a routine's probation waits
    // for; a partial one (`--from`) proves nothing about the start.
    if (result.ok && params.from === undefined) {
      markVerified(contentHash(text), params.file);
      const recipeFile = recipePathFor(params.file);
      if (existsSync(recipeFile)) {
        await this.core.exportCookieJar(recipeFileHosts(recipeFile));
        const last = this.core.store.lastAction()?.id ?? 0;
        const checked = last >= first ? await checkRecipe(this.core, params.file, text, flow, resolveRunValues(flow, params.params ?? {}).values, { first, last, finished }) : undefined;
        if (checked) result.lines.push(`recipe: ${checked}`);
      }
    }
    return { text: [...result.lines, ...formatOutputs(result.outputs)].join('\n'), data: result };
  }

  async flowExport(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(FlowExportSchema, rawParams);
    const flow = parseFlow(readFileSync(params.file, 'utf8'));
    const code = flowToPlaywright(flow);
    const out = params.out ?? `${params.file.replace(/\.ya?ml$/i, '')}.spec.ts`;
    ensurePrivateDir(dirname(out));
    writePrivateFile(out, code, { replace: true });
    return { text: out, data: { file: out }, files: [out] };
  }

  async flowImport(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(FlowImportSchema, rawParams);
    const json: unknown = JSON.parse(readFileSync(params.file, 'utf8'));
    let skipped: string[] = [];
    const flow = importChromeRecording(json, (types) => (skipped = types));
    ensurePrivateDir(dirname(params.out));
    writePrivateFile(params.out, stringifyFlow(flow), { replace: true });
    const notes = [
      ...(skipped.length > 0 ? [`warning: ${skipped.length} steps have no equivalent and were left out: ${[...new Set(skipped)].join(', ')}`] : []),
      ...(flow.params ? [`secret params to pass at run time: ${Object.keys(flow.params).join(', ')}`] : []),
    ];
    return { text: [params.out, ...notes].join('\n'), data: { file: params.out }, files: [params.out] };
  }
}
