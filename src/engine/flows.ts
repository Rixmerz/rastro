// Implements the six RPC methods engine.ts stubs out: human capture
// (recordStart/recordStop) and the flow file operations (flowSave/flowRun/
// flowExport/flowImport). Human capture drives the same `runAction` pipeline
// as agent actions and flow steps, just with `source: 'human'` and a
// pre-resolved locator bundle from the in-page capture script instead of a
// `ref`.

import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { z } from 'zod';
import type { Page } from 'playwright-core';
import type { ActionRecord, EventBucket, RequestRecord, RpcResult } from '../core/types.ts';
import { RastroError } from '../core/types.ts';
import { expandHome, writePrivateFile } from '../core/files.ts';
import { ensurePrivateDir } from '../core/paths.ts';
import { toNavigableUrl } from '../core/target.ts';
import { buildSummary } from '../format/summary.ts';
import { quote } from '../format/text.ts';
import { dangerInUrl } from '../flood/danger.ts';
import { actionsToFlow, navigationHosts, parseFlow, stepKind, stringifyFlow, type Flow, type FlowStep } from '../flow/format.ts';
import { CheckWalk, formatCheck, standInFor, type FlowCheck } from '../flow/check.ts';
import { exportNotes, flowToPlaywright } from '../flow/export-playwright.ts';
import { mergeGestures, type GestureNote } from '../flow/gestures.ts';
import { importChromeRecording } from '../flow/import-chrome.ts';
import type { CapturedEvent } from '../flow/capture-script.ts';
import { evaluateCondition, runFlow, type FlowRunnerCore } from '../flow/runner.ts';
import { isCallerParam, isRequired, paramsOfFlow, resolveRunValues, validateFlowParams } from '../routines/params.ts';
import { contentHash, markVerified } from '../routines/state.ts';
import { recipeFileHosts, recipePathFor } from '../link/recipe.ts';
import { formatOutputs, formatWrites } from '../routines/result.ts';
import { GestureCapture } from './capture.ts';
import { waitForPendingSave, withTimeLimit, writesSince } from './run-writes.ts';
import { assertTrustedText, resolveLoginFile, writeHosts } from '../routines/trust.ts';
import { assertWithin } from '../security/policy.ts';
import type { EngineCore } from './engine.ts';
import { setPermissions } from './permissions.ts';
import type { Permissions } from './session.ts';
import { checkRecipe } from './link-run.ts';

const ParamsSchema = z.record(z.string(), z.string()).optional();
const RecordStartSchema = z.object({
  url: z.string().optional(),
  continue: z.string().optional(),
  at: z.number().optional(),
  params: ParamsSchema,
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
  params: ParamsSchema,
  limitMs: z.number().positive().optional(),
});
const FlowCheckSchema = z.object({ file: z.string(), params: ParamsSchema, limitMs: z.number().positive().optional() });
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

function attributedByAction(core: FlowRunnerCore, actions: ActionRecord[]): Map<number, RequestRecord[]> {
  const map = new Map<number, RequestRecord[]>();
  for (const action of actions) map.set(action.id, core.store.requests({ actionId: action.id }));
  return map;
}

/** Overwriting someone's edits leaves them no way back: the previous text stays next to the new one. */
export function keepPrevious(file: string, next: string): string | undefined {
  if (!existsSync(file) || readFileSync(file, 'utf8') === next) return undefined;
  copyFileSync(file, `${file}.bak`);
  return `the previous version is in ${file}.bak`;
}

/** Writes a flow without touching the permissions of a folder that was already there. */
function writeFlowFile(file: string, text: string): string | undefined {
  if (!existsSync(dirname(file))) ensurePrivateDir(dirname(file));
  const kept = keepPrevious(file, text);
  writePrivateFile(file, text, { replace: true });
  return kept;
}

/** `allowUpload` of a manifest as the absolute directories the session wants. */
export function uploadDirsOf(dirs: string[] | undefined): string[] {
  return (dirs ?? []).map((d) => resolve(expandHome(d)));
}

/**
 * Runs `fn` with these permissions and nothing of the session's, which come
 * back whatever happens. `by` is who asked, for the trace.
 */
export async function withPermissions<T>(core: EngineCore, next: Partial<Permissions>, by: string, fn: () => Promise<T>): Promise<T> {
  // Also on a live session: it takes the cookies an HTTP run renewed meanwhile.
  await core.open({});
  const previous = core.requireSession().permissions();
  setPermissions(core, next, by);
  try {
    return await fn();
  } finally {
    if (core.session !== undefined) setPermissions(core, previous, `end of ${by}`);
  }
}

/** What a routine's file asks for, if the policy lets it: the same for `routine run` and `flow run`. */
export function permissionsOf(core: EngineCore, flow: Flow, values: Record<string, string>): Partial<Permissions> {
  const allowUpload = uploadDirsOf(flow.tool?.allowUpload);
  // What the file declares has to fit the policy; what is only read off its steps is trimmed to it.
  assertWithin(core.policy, { allowWrite: flow.tool?.allowWrite, allowUpload });
  return { allowWrite: writeHosts(flow, values, core.policy), allowUpload, approveWrites: core.policy.approveWrites };
}

type Gesture = Exclude<CapturedEvent, { kind: 'missed' }>;

/** One recording, from its start until it is saved. */
interface Recording {
  name: string;
  /** The flow being continued, the steps kept from it and where it lives. */
  from?: { flow: Flow; steps: FlowStep[]; file: string };
  /** The recorded actions in order, the initial `open` included. */
  ids: number[];
  notes: Map<number, GestureNote>;
  gestures: number;
  /** What a flow cannot carry, and how often it happened. */
  missed: Map<string, number>;
  capture: GestureCapture | undefined;
}

/** How long a stop waits for the answers its steps expect. */
const PENDING_ANSWER_MS = 3000;

export class FlowController {
  private readonly core: EngineCore;
  private active: Recording | undefined;
  /** Stopped, but not written anywhere yet. */
  private unsaved: Recording | undefined;
  private queue: Promise<void> = Promise.resolve();
  private waiting = 0;
  private last: { id: number; tabId: string } | undefined;

  constructor(core: EngineCore) {
    this.core = core;
  }

  // --- human capture -----------------------------------------------------

  async recordStart(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(RecordStartSchema, rawParams);
    const headed = process.env.RASTRO_RECORD_HEADLESS !== '1';
    if (this.active && this.active.gestures > 0) {
      throw new RastroError(`a recording with ${this.active.gestures} gestures is still going`, 'finish it first: rastro record stop --save <name>');
    }

    const recording: Recording = { name: 'recorded', ids: [], notes: new Map(), gestures: 0, missed: new Map(), capture: undefined };
    let values: Record<string, string> = {};
    if (params.continue !== undefined) {
      const flow = readFlow(params.continue);
      const at = params.at ?? flow.steps.length + 1;
      if (at < 1 || at > flow.steps.length + 1) throw new RastroError(`no step ${at}: the flow has ${flow.steps.length}`);
      recording.name = flow.name;
      recording.from = { flow, steps: flow.steps.slice(0, at - 1), file: params.continue };
      values = validateFlowParams({ ...flow, tool: undefined }, params.params);
    } else if (params.params && Object.keys(params.params).length > 0) {
      throw new RastroError('--param only goes with --continue');
    }
    const url = params.url === undefined ? undefined : toNavigableUrl(params.url);

    if (!this.core.session || this.core.openedToCheck) {
      // Recording is an intentional, human-driven session: allow writes to
      // the host being recorded, the same reasoning as the flow runner's
      // auto-launch (see runner.ts). The host comes from `url` when given,
      // else from the continued flow's own navigations.
      const hosts = url !== undefined ? [new URL(url).hostname] : navigationHosts(recording.from?.steps ?? [], values).slice(0, 1);
      await this.core.open({ headed, allowWrite: hosts.filter(Boolean), implied: true });
    } else if (headed) {
      // A session opened earlier is headless, and a human cannot drive what
      // they cannot see. Switching costs a relaunch (headed is a property of
      // the browser process), so ask for it explicitly and pass nothing else:
      // the existing allowlist and dialog policy must survive.
      await this.core.open({ headed });
    }

    const dropped = this.unsaved;
    await this.active?.capture?.stop();
    this.active = undefined;
    this.last = undefined;
    if (url !== undefined) {
      // The initial navigation is "the first action recorded after start"
      // (recordStop's contract): a flow saved from this session needs it to
      // be able to open the page on its own when run standalone later.
      const openRes = await this.core.open({ url });
      const openId = (openRes.data as { action: number } | null)?.action;
      if (openId !== undefined) recording.ids.push(openId);
    }

    if (recording.from && recording.from.steps.length > 0) {
      const result = await runFlow({ core: this.core }, { ...recording.from.flow, steps: recording.from.steps }, { params: values });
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

    await this.core.ensureAlive();
    // Whoever is recording sees the question and answers it; without a window
    // nobody can, and the session's own policy does.
    this.core.session!.personAnswers = headed;
    recording.capture = new GestureCapture(this.core.session!.context, (event, page) => this.take(recording, event, page));
    await recording.capture.start();
    this.active = recording;
    this.unsaved = undefined;
    const lines = ['recording started'];
    if (recording.from) lines.push(`continuing ${recording.from.file} after step ${recording.from.steps.length}`);
    if (dropped) lines.push(`the previous recording (${dropped.gestures} gestures) was never saved and is gone`);
    return { text: lines.join('\n'), data: null };
  }

  async recordStop(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(RecordStopSchema, rawParams);
    const recording = this.active ?? this.unsaved;
    if (!recording) throw new RastroError('nothing is being recorded', 'rastro record start <url>');
    if (this.active) {
      // The text still in a field and the gestures already made are part of
      // the recording; what comes after this line is not.
      await recording.capture?.stop();
      await this.queue;
      await this.answersOf(recording.ids);
      if (this.core.session) this.core.session.personAnswers = false;
      this.active = undefined;
      this.unsaved = recording;
    }

    const { flow, captured } = this.flowOf(recording);
    const target = params.save ?? recording.from?.file;
    const lines = [`recorded ${captured} steps`];
    if (recording.gestures === 0) lines.push('warning: no gesture was recorded');
    if (recording.missed.size > 0) {
      const what = [...recording.missed].map(([name, n]) => (n > 1 ? `${name} (${n} times)` : name));
      lines.push(`warning: the flow is incomplete, this has no step: ${what.join(', ')}`);
    }

    // Overwriting a flow with less than it had is how a recording destroys one.
    const nothingNew = flow.steps.length === 0 || (recording.from !== undefined && captured === 0);
    let savedPath: string | undefined;
    if (target === undefined) {
      if (flow.steps.length > 0) lines.push('not saved yet: rastro record stop --save <name>');
    } else if (nothingNew) {
      lines.push(`nothing to save${existsSync(target) ? `: ${target} is as it was` : ''}`);
      this.unsaved = undefined;
    } else {
      const kept = writeFlowFile(target, stringifyFlow(flow));
      savedPath = target;
      lines.push(`saved to ${target}`, ...(kept ? [kept] : []));
      const secrets = Object.entries(flow.params ?? {}).filter(([, def]) => def.secret && def.from === undefined).map(([n]) => n);
      if (secrets.length > 0) lines.push(`secret params to pass at run time: ${secrets.join(', ')}`);
      this.unsaved = undefined;
    }
    return { text: lines.join('\n'), data: { steps: captured, file: savedPath ?? null } };
  }

  private flowOf(recording: Recording): { flow: Flow; captured: number } {
    const actions = recording.ids.map((id) => this.core.store.getAction(id)).filter((a): a is ActionRecord => a !== null);
    const merged = mergeGestures(actions, attributedByAction(this.core, actions), recording.notes);
    const captured = actionsToFlow(recording.name, merged.actions, merged.attributed, { exposes: (t) => this.exposes(t) });

    const steps = renumberSteps([...(recording.from?.steps ?? []), ...captured.steps]);
    const params = { ...captured.params, ...recording.from?.flow.params };
    const flow: Flow = { name: recording.name, steps };
    // Continuing a routine must not strip the manifest that makes it one.
    if (recording.from?.flow.tool) flow.tool = recording.from.flow.tool;
    if (recording.from?.flow.onBlocked) flow.onBlocked = recording.from.flow.onBlocked;
    if (Object.keys(params).length > 0) flow.params = params;
    return { flow, captured: captured.steps.length };
  }

  /** Whether a text carries a secret typed in this session. Very short ones are left alone: they are in every text. */
  private exposes(text: string): boolean {
    return this.core.secrets.has(text) || (text.length >= 6 && this.core.secrets.mask(text) !== text);
  }

  /** A step expects the answer of its requests, and the last ones can still be on their way. */
  private async answersOf(ids: number[]): Promise<void> {
    const deadline = Date.now() + PENDING_ANSWER_MS;
    const pending = (): boolean => ids.some((id) => this.core.store.requests({ actionId: id }).some((r) => r.status === undefined && r.failed === undefined));
    while (pending() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  }

  /** Runs as the gesture arrives; handling it can wait for the ones before it. */
  private take(recording: Recording, event: CapturedEvent, page: Page): void {
    if (event.kind === 'missed') {
      recording.missed.set(event.what, (recording.missed.get(event.what) ?? 0) + 1);
      return;
    }
    // When it happened, on the session clock. The page's clock and this one
    // are the same machine's; a lag that makes no sense falls back to now.
    const lag = Date.now() - event.ts;
    const at = this.core.now() - (lag >= 0 && lag < 10_000 ? lag : 0);
    recording.gestures += 1;
    this.waiting += 1;
    // One at a time and in order of arrival, each with its whole `runAction`.
    this.queue = this.queue.then(async () => {
      this.waiting -= 1;
      try {
        await this.handleGesture(recording, event, page, at);
      } catch {
        // Its tab closed or the browser went away: the gesture still happened.
        this.noteGesture(recording, event, this.core.session?.tabIdForPage(page) ?? this.last?.tabId ?? this.core.session?.activeTabId ?? 't1', at);
      }
    });
  }

  private async handleGesture(recording: Recording, event: Gesture, page: Page, at: number): Promise<void> {
    // R15: record the gesture against the tab it actually came from, not
    // whatever tab happens to be "active" (e.g. a popup opened mid-flow).
    const session = this.core.session;
    const tabId = session?.tabIdForPage(page);
    if (!session || tabId === undefined) throw new Error('the tab is gone');
    const previousActiveTabId = session.activeTabId;
    session.activeTabId = tabId;

    let result: RpcResult;
    try {
      result = await this.core.runAction({
        kind: event.kind,
        source: 'human',
        ...(event.bundle.css !== undefined ? { target: event.bundle } : {}),
        targetName: targetNameOf(event),
        value: event.value,
        secret: event.secret,
        startedAt: at,
        // R4: the next gesture closes this one's window, so a burst of clicks
        // does not cost a quiet wait each.
        cut: () => this.waiting > 0,
        perform: async () => {},
      });
    } finally {
      if (session.tab(previousActiveTabId)) session.activeTabId = previousActiveTabId;
    }
    const id = (result.data as { action: number } | null)?.action;
    if (id !== undefined) this.settle(recording, event, id, tabId, at);
  }

  /** A gesture whose page is gone, kept without looking at what it caused. */
  private noteGesture(recording: Recording, event: Gesture, tabId: string, at: number): void {
    const id = this.core.store.nextActionId();
    this.core.store.addAction({
      id, source: 'human', kind: event.kind, tabId, targetName: targetNameOf(event), secret: event.secret,
      t0: at, t1: at, urlBefore: event.url, urlAfter: event.url,
      ...(event.bundle.css !== undefined ? { target: event.bundle } : {}),
      ...(event.value !== undefined ? { value: event.value } : {}),
    });
    this.settle(recording, event, id, tabId, at);
  }

  private settle(recording: Recording, event: Gesture, id: number, tabId: string, at: number): void {
    recording.ids.push(id);
    if (event.detail !== undefined) recording.notes.set(id, { detail: event.detail });
    // `runAction` read the address when it got around to this gesture, which
    // can be after the page moved on; the gesture carries the one it was made on.
    const { store } = this.core;
    store.updateAction(id, { urlBefore: event.url });
    const previous = this.last;
    this.last = { id, tabId };
    if (previous) {
      this.closeWindow(previous.id, id, at);
      if (previous.tabId === tabId) store.updateAction(previous.id, { urlAfter: event.url });
      this.resummarize(previous.id);
    }
    this.resummarize(id);
  }

  /** R4: what happened at or after the next gesture is that gesture's, even if
   * the previous one's window was still open. */
  private closeWindow(fromId: number, toId: number, cutoff: number): void {
    const { store } = this.core;
    for (const req of store.requests({ actionId: fromId })) {
      if (req.t >= cutoff) store.setRequestAttribution(req.id, toId, 'attributed');
    }
    const late = store.events({ actionId: fromId }).filter((ev) => ev.t >= cutoff && ev.type !== 'action_start' && ev.type !== 'action_end');
    if (late.length > 0) store.setEventAttribution(late.map((ev) => ev.id), toId, 'attributed');
  }

  /** The line `history` prints, after the effects have moved. */
  private resummarize(id: number): void {
    const { store } = this.core;
    const action = store.getAction(id);
    if (!action?.summary) return;
    const mine = <T extends { bucket: EventBucket | null }>(r: T): boolean => r.bucket === 'attributed';
    const { hiddenBackground, hiddenUnattributed, newElements, blocked } = action.summary;
    store.updateAction(id, {
      summary: buildSummary({
        action,
        attributedRequests: store.requests({ actionId: id }).filter(mine),
        attributedEvents: store.events({ actionId: id }).filter(mine),
        hiddenBackground,
        hiddenUnattributed,
        newElements,
        ...(blocked !== undefined ? { blocked } : {}),
      }),
    });
  }

  // --- flow file operations ------------------------------------------------

  async flowSave(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(FlowSaveSchema, rawParams);
    const actions = this.core.store.actions({ from: params.from, to: params.to });
    const name = params.name ?? basename(params.file).replace(/\.ya?ml$/i, '');
    const flow = actionsToFlow(name, actions, attributedByAction(this.core, actions), { exposes: (t) => this.exposes(t) });
    if (flow.steps.length === 0) throw new RastroError('there is nothing to save: no action in that range makes a step', 'rastro history');
    const kept = writeFlowFile(params.file, stringifyFlow(flow));
    return { text: `saved ${flow.steps.length} steps to ${params.file}${kept ? `\n${kept}` : ''}`, data: { file: params.file, steps: flow.steps.length } };
  }

  async flowRun(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(FlowRunSchema, rawParams);
    const text = readText(params.file);
    const flow = parseFlow(text);
    const { core } = this;
    // With `--from` a missing param can belong to a skipped step; the runner says which is needed.
    const values = params.from === undefined ? validateFlowParams(flow, params.params) : validateFlowParams({ ...flow, tool: undefined }, params.params);
    const opts: { from?: number; params: Record<string, string> } = { params: values };
    if (params.from !== undefined) opts.from = params.from;

    const { tool } = flow;
    const start = core.now();
    const firstAction = (core.store.lastAction()?.id ?? 0) + 1;
    const run = async (): Promise<Awaited<ReturnType<typeof runFlow>>> => {
      const result = await runFlow({ core }, flow, opts);
      // Its lists end with the run, so a save still to come has to come first.
      if (result.ok && tool && tool.effect !== 'read') await waitForPendingSave(core, firstAction);
      return result;
    };
    // The lists a routine's file asks for hold whichever command runs it, and need the same trust.
    const lists = tool && (tool.allowWrite !== undefined || tool.allowUpload !== undefined) ? permissionsOf(core, flow, values) : undefined;
    if (lists && core.policy.routines === 'trusted') {
      assertTrustedText(flow.name, text, tool!.login === undefined ? undefined : readText(resolveLoginFile(tool!.login, params.file)));
    }
    const result = await withTimeLimit(core, params.limitMs, () => (lists ? withPermissions(core, lists, `flow ${flow.name}`, run) : run()));
    const finished = core.now();
    if (!result.ok) result.lines.push(formatWrites(writesSince(core, start)));
    if (result.blocked !== undefined) result.lines.push(`hint: ${blockedHint(result.failedStep)}`);
    // A whole run of these exact bytes is what a routine's probation waits
    // for; a partial one (`--from`) proves nothing about the start.
    if (result.ok && params.from === undefined) {
      markVerified(contentHash(text), params.file);
      const recipeFile = recipePathFor(params.file);
      if (existsSync(recipeFile)) {
        await core.exportCookieJar(recipeFileHosts(recipeFile));
        const last = core.store.lastAction()?.id ?? 0;
        const checked = last >= firstAction ? await checkRecipe(core, params.file, text, flow, resolveRunValues(flow, params.params ?? {}).values, { first: firstAction, last, finished }) : undefined;
        if (checked) result.lines.push(`recipe: ${checked}`);
      }
    }
    return { text: [...result.lines, ...formatOutputs(result.outputs)].join('\n'), data: result };
  }

  /**
   * Walks the flow with every write cut, in a tab of its own: a page that
   * tries its save again a minute later has to be gone by the time the
   * session's own allowlist is back.
   */
  async flowCheck(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(FlowCheckSchema, rawParams);
    const flow = readFlow(params.file);
    const { core } = this;

    const values = validateFlowParams({ ...flow, tool: undefined }, params.params);
    for (const [name, def] of Object.entries(paramsOfFlow(flow))) {
      if (isCallerParam(def) && isRequired(def) && values[name] === undefined) values[name] = standInFor(def);
    }
    const steps = withoutMissingFiles(flow.steps, params.params ?? {}, flow.params ?? {});

    const uploads = uploadDirsOf(flow.tool?.allowUpload);
    assertWithin(core.policy, { allowUpload: uploads });
    const unchosen = !core.session || core.openedToCheck;
    if (!core.session) await core.open({ allowWrite: [] });
    // Off during the walk, whose first step would otherwise open it for real.
    core.openedToCheck = false;
    await core.ensureAlive();
    const session = core.session!;
    const previousTab = session.activeTabId;
    const previousRefuse = session.refuse;
    const page = await session.context.newPage();
    const start = core.now();
    const walk = new CheckWalk(() => core.store.events({ since: start, types: ['blocked_write'] }));
    let check: FlowCheck;
    try {
      session.activeTabId = session.tabIdForPage(page)!;
      await core.ensureAlive();
      session.refuse = ({ url, resourceType }) => (/^(?:script|stylesheet|font)$/i.test(resourceType) || dangerInUrl(url) === undefined ? undefined : 'blocked');
      check = await withTimeLimit(core, params.limitMs, () => withPermissions(core, { allowWrite: [], approveWrites: false, allowUpload: [...session.uploadDirs.slice(1), ...uploads] }, `flow check ${flow.name}`, async () => {
        const run = await runFlow({ core }, { ...flow, steps }, { params: values, onStep: walk.onStep });
        const done: FlowCheck = { ok: run.ok, checked: walk.checked, total: flow.steps.length, wouldSend: walk.wouldSend };
        if (walk.uncheckedFrom !== undefined) done.uncheckedFrom = walk.uncheckedFrom;
        if (!run.ok) {
          const [, step, reason] = /^step (\S+) failed: ([\s\S]*)$/.exec(run.reason ?? '') ?? [];
          done.failedStep = step ?? String(run.failedStep ?? '');
          done.reason = reason ?? run.reason ?? 'unknown error';
          if (run.blocked !== undefined) done.blocked = run.blocked;
          else if (flow.tool?.loginWhen && (await evaluateCondition(core, flow.tool.loginWhen, []))) {
            done.blocked = 'login';
            done.reason = 'the site asks to log in: log in with this session first';
          }
        }
        // Closed before the lists come back, and left before that: a tab that closes under the session is news.
        if (session.tab(previousTab)) session.activeTabId = previousTab;
        await page.close();
        return done;
      }));
    } finally {
      await page.close().catch(() => undefined);
      session.refuse = previousRefuse;
      core.openedToCheck = unchosen;
      if (session.tab(previousTab)) session.activeTabId = previousTab;
    }
    return { text: formatCheck(flow.name, check, walk.lines), data: check };
  }

  async flowExport(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(FlowExportSchema, rawParams);
    const flow = readFlow(params.file);
    const code = flowToPlaywright(flow);
    const notes = exportNotes(flow);
    const out = params.out ?? `${params.file.replace(/\.ya?ml$/i, '')}.spec.ts`;
    const kept = writeFlowFile(out, code);
    return { text: [out, ...notes.map((n) => `warning: ${n}`), ...(kept ? [kept] : [])].join('\n'), data: { file: out, notes }, files: [out] };
  }

  async flowImport(rawParams: Record<string, unknown>): Promise<RpcResult> {
    const params = parse(FlowImportSchema, rawParams);
    let json: unknown;
    try {
      json = JSON.parse(readText(params.file));
    } catch (err) {
      if (err instanceof RastroError) throw err;
      throw new RastroError(`${params.file} is not JSON: ${(err as Error).message}`, 'export the recording from DevTools as JSON');
    }
    const { flow, skipped } = importChromeRecording(json);
    const kept = writeFlowFile(params.out, stringifyFlow(flow));
    const secrets = Object.keys(flow.params ?? {});
    const lines = [
      `imported ${flow.steps.length} steps${skipped.length > 0 ? `, skipped ${skipped.length}: ${[...new Set(skipped)].map((t) => quote(t, 40)).join(', ')}` : ''}`,
      `saved to ${params.out}`,
      ...(kept ? [kept] : []),
      ...(secrets.length > 0 ? [`secret params to pass at run time: ${secrets.join(', ')}`] : []),
    ];
    return { text: lines.join('\n'), data: { file: params.out, steps: flow.steps.length, skipped }, files: [params.out] };
  }
}

function readText(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new RastroError(`no such file: ${file}`);
    throw err;
  }
}

function readFlow(file: string): Flow {
  return parseFlow(readText(file));
}

function targetNameOf(event: Gesture): string {
  const { label, name, text, placeholder, testId } = event.bundle;
  return label ?? name ?? text ?? placeholder ?? testId ?? '';
}

export function blockedHint(step: number | string | undefined): string {
  return `answer it in a visible browser (rastro open --headed), then go on from there (flow run --from ${step ?? 'n'}); a flow that deals with it itself says onBlocked: continue`;
}

/** Without a file to attach, an upload step is checked as far as its field: hovering finds it and sends nothing. */
function withoutMissingFiles(steps: FlowStep[], given: Record<string, string>, declared: NonNullable<Flow['params']>): FlowStep[] {
  return steps.map((step) => {
    const raw = step as unknown as { upload?: object; value?: string; then?: FlowStep[]; else?: FlowStep[] };
    if (stepKind(step) === 'if') {
      return { ...step, then: withoutMissingFiles(raw.then!, given, declared), ...(raw.else ? { else: withoutMissingFiles(raw.else, given, declared) } : {}) } as FlowStep;
    }
    const param = raw.upload === undefined ? undefined : /^\{\{\s*(\w+)\s*\}\}$/.exec(raw.value ?? '')?.[1];
    if (param === undefined || given[param] !== undefined || declared[param]?.default !== undefined) return step;
    return { hover: raw.upload } as unknown as FlowStep;
  });
}
