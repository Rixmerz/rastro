#!/usr/bin/env node
// CLI entry point. Parses argv, calls the daemon, and applies the output
// contract (text vs --json, >4 KB spills to a file).

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ACT_KINDS } from '../core/act-kinds.ts';
import { RastroError } from '../core/types.ts';
import { toNavigableUrl } from '../core/target.ts';
import type { RpcMethod } from '../core/types.ts';
import { call, listSessions, type CallOptions } from '../daemon/client.ts';
import { ensurePrivateDir, resolveFlowRef, sessionPaths } from '../core/paths.ts';
import { describeAllowWrite, describeBinding, discoverProfiles, formatProfiles, inspectLock, loadBinding, OWN_PROFILE, resolveProfileRef, saveBinding } from '../core/profiles.ts';
import type { EmitLang } from '../link/emit.ts';
import type { EngineChoice } from '../routines/dispatch.ts';
import type { McpLimits } from '../mcp/limits.ts';
import { writePrivateFile } from '../core/files.ts';
import { secretGet, secretList, secretRemove, secretSet } from '../security/vault.ts';
import { readPiped, readSecretInteractively, requirePerson } from './prompt.ts';
import {
  UsageError,
  USAGE,
  TOP_LEVEL_HELP,
  parseGlobalFlags,
  parseKeyValues,
  resolvePath,
  splitList,
  takeTimeout,
  toNumber,
} from './args.ts';
import type { Dispatch } from './args.ts';
import { atMost, dispatchAct, dispatchDialog, dispatchDrag, dispatchFill, dispatchPress, dispatchScroll, dispatchSteps, dispatchTabs, dispatchWait, isRef, sub, str, bool, list } from './surface.ts';
import { VERSION } from '../version.ts';

const MAX_INLINE_BYTES = 4096;
const CLOSE_MS = 120_000;

/** What only `flow` and `routine` commands need. They bring the YAML and
 * schema libraries, half of the start-up time of a plain `click`. */
async function loadRoutineModules() {
  const [registry, emit, dispatcher, state, trust, format] = await Promise.all([
    import('../routines/registry.ts'),
    import('../link/emit.ts'),
    import('../routines/dispatch.ts'),
    import('../routines/state.ts'),
    import('../routines/trust.ts'),
    import('../flow/format.ts'),
  ]);
  return { ...registry, ...emit, ...dispatcher, ...state, ...trust, ...format };
}
let routines: Awaited<ReturnType<typeof loadRoutineModules>>;
/** Loaded only by the commands that ask it here: the daemon applies it to the rest. */
let policy: typeof import('../security/policy.ts');
let secretUse: typeof import('../security/secret-use.ts');

/** Version of the `--json` envelope. Bumped when its shape, or the shape of a
 * command's `data`, changes in a way a parser would notice. */
const JSON_SCHEMA_VERSION = 1;

/** Every `--json` answer is one line on stdout: `{schemaVersion, ok, data}`
 * on success, `{schemaVersion, ok: false, error}` on failure. A routine that
 * ran and failed is `ok: false` with its result in `data`. */
function printJson(data: unknown, ok = true): void {
  console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ok, data }));
}

function requirePositional(positionals: string[], index: number, name: string, usage: string): string {
  const value = positionals[index];
  if (value === undefined) throw new UsageError(`missing ${name}\nusage: ${usage}`);
  return value;
}

const isActKind = (kind: string): boolean => (ACT_KINDS as readonly string[]).includes(kind);

/** Maps one CLI command + its remaining args to an RPC method and params. */
function dispatch(command: string, argv: string[]): Dispatch {
  switch (command) {
    case 'open': {
      const { values, positionals } = sub(argv, {
        headed: { type: 'boolean' },
        'allow-write': { type: 'string' },
        'allow-upload': { type: 'string' },
        'allow-file': { type: 'string' },
        'allow-hosts': { type: 'string' },
        'approve-writes': { type: 'boolean' },
        dialogs: { type: 'string' },
        'pw-trace': { type: 'boolean' },
        proxy: { type: 'string' },
        'quiet-ms': { type: 'string' },
        'max-window-ms': { type: 'string' },
        'timeout-ms': { type: 'string' },
        profile: { type: 'string' },
        viewport: { type: 'string' },
        mobile: { type: 'boolean' },
        geolocation: { type: 'string' },
        'http-auth': { type: 'string' },
      });
      atMost(positionals, 1, 'open', 'one address');
      return {
        method: 'open',
        params: {
          url: positionals[0] === undefined ? undefined : toNavigableUrl(positionals[0], process.cwd()),
          headed: bool(values.headed),
          allowWrite: splitList(str(values['allow-write'])),
          allowUpload: splitList(str(values['allow-upload']))?.map((p) => resolvePath(p)),
          allowFiles: splitList(str(values['allow-file']))?.map((p) => resolvePath(p)),
          allowHosts: splitList(str(values['allow-hosts'])),
          approveWrites: bool(values['approve-writes']),
          dialogs: str(values.dialogs),
          pwTrace: bool(values['pw-trace']),
          proxy: str(values.proxy),
          quietMs: toNumber(str(values['quiet-ms']), '--quiet-ms'),
          maxWindowMs: toNumber(str(values['max-window-ms']), '--max-window-ms'),
          timeoutMs: toNumber(str(values['timeout-ms']), '--timeout-ms'),
          profile: str(values.profile),
          viewport: str(values.viewport),
          mobile: bool(values.mobile),
          geolocation: str(values.geolocation),
          httpAuth: str(values['http-auth']),
        },
      };
    }
    case 'goto': {
      const { positionals } = sub(argv, {});
      atMost(positionals, 1, 'goto', 'one address');
      return { method: 'goto', params: { url: toNavigableUrl(requirePositional(positionals, 0, 'url', USAGE.goto ?? ''), process.cwd()) } };
    }
    case 'viewport': {
      const { values, positionals } = sub(argv, { mobile: { type: 'boolean' }, scale: { type: 'string' } });
      atMost(positionals, 1, 'viewport', 'one size');
      return {
        method: 'viewport',
        params: { size: positionals[0], mobile: bool(values.mobile), scale: toNumber(str(values.scale), '--scale') },
      };
    }
    case 'back':
    case 'forward':
    case 'reload':
      atMost(sub(argv, {}).positionals, 0, command);
      return { method: command, params: {} };
    case 'view': {
      const { values, positionals } = sub(argv, {
        region: { type: 'string' },
        all: { type: 'boolean' },
        urls: { type: 'boolean' },
        find: { type: 'string' },
        from: { type: 'string' },
      });
      atMost(positionals, 1, 'view', 'one region');
      const [region = str(values.region)] = positionals;
      // `view e12` asks about one element, which is another command.
      if (region !== undefined && isRef(region)) return { method: 'detail', params: { ref: region } };
      return {
        method: 'view',
        params: { region, all: bool(values.all), urls: bool(values.urls), find: str(values.find), from: toNumber(str(values.from), '--from') },
      };
    }
    case 'read': {
      const { values, positionals } = sub(argv, {
        region: { type: 'string' },
        ref: { type: 'string' },
        find: { type: 'string' },
        max: { type: 'string' },
      });
      atMost(positionals, 1, 'read', 'one ref or region');
      const [what] = positionals;
      const ref = str(values.ref) ?? (what !== undefined && isRef(what) ? what : undefined);
      return {
        method: 'read',
        params: { region: str(values.region) ?? (ref === undefined ? what : undefined), ref, find: str(values.find), max: toNumber(str(values.max), '--max') },
      };
    }
    case 'act': {
      const [ref, kind, ...more] = argv;
      if (ref === undefined || kind === undefined) throw new UsageError(`act needs a ref and a kind\nusage: ${USAGE.act}`);
      if (!isActKind(kind)) throw new UsageError(`unknown act kind "${kind}"\nusage: ${USAGE.act}`);
      return dispatch(kind, [ref, ...more]);
    }
    case 'click':
    case 'dblclick':
    case 'check':
    case 'uncheck':
    case 'hover':
    case 'clear':
    case 'type':
    case 'select':
    case 'upload':
      return dispatchAct(command, argv);
    case 'fill':
      return dispatchFill(argv);
    case 'press':
      return dispatchPress(argv);
    case 'scroll':
      return dispatchScroll(argv);
    case 'drag':
      return dispatchDrag(argv);
    case 'wait':
      return dispatchWait(argv);
    case 'dialog':
      return dispatchDialog(argv);
    case 'steps':
      return dispatchSteps(argv, dispatch);
    case 'detail': {
      const { positionals } = sub(argv, {});
      atMost(positionals, 1, 'detail', 'one ref');
      return { method: 'detail', params: { ref: requirePositional(positionals, 0, 'ref', USAGE.detail ?? '') } };
    }
    case 'history': {
      const { values, positionals } = sub(argv, {
        limit: { type: 'string' },
        from: { type: 'string' },
        to: { type: 'string' },
      });
      atMost(positionals, 0, 'history');
      return {
        method: 'history',
        params: {
          limit: toNumber(str(values.limit), '--limit'),
          from: toNumber(str(values.from), '--from'),
          to: toNumber(str(values.to), '--to'),
        },
      };
    }
    case 'effects': {
      const { values, positionals } = sub(argv, { all: { type: 'boolean' } });
      atMost(positionals, 1, 'effects', 'one action id');
      const id = requirePositional(positionals, 0, 'id', USAGE.effects ?? '');
      return { method: 'effects', params: { action: toNumber(id, 'id'), all: bool(values.all) } };
    }
    case 'trace': {
      const { values, positionals } = sub(argv, {
        action: { type: 'string' },
        since: { type: 'string' },
        type: { type: 'string' },
        bg: { type: 'boolean' },
        limit: { type: 'string' },
        find: { type: 'string' },
        url: { type: 'string' },
        method: { type: 'string' },
        status: { type: 'string' },
      });
      atMost(positionals, 0, 'trace');
      return {
        method: 'trace',
        params: {
          action: toNumber(str(values.action), '--action'),
          since: toNumber(str(values.since), '--since'),
          type: splitList(str(values.type)),
          bg: bool(values.bg),
          limit: toNumber(str(values.limit), '--limit'),
          find: str(values.find),
          url: str(values.url),
          method: str(values.method),
          status: str(values.status),
        },
      };
    }
    case 'request': {
      const { values, positionals } = sub(argv, {
        body: { type: 'boolean' },
        full: { type: 'boolean' },
        curl: { type: 'boolean' },
        reveal: { type: 'boolean' },
      });
      atMost(positionals, 1, 'request', 'one request id');
      const id = requirePositional(positionals, 0, 'id', USAGE.request ?? '');
      return {
        method: 'request',
        params: { id, body: bool(values.body), full: bool(values.full), curl: bool(values.curl), reveal: bool(values.reveal) },
      };
    }
    case 'snapshot': {
      const { values, positionals } = sub(argv, { before: { type: 'boolean' }, after: { type: 'boolean' } });
      atMost(positionals, 1, 'snapshot', 'one action id');
      const id = requirePositional(positionals, 0, 'id', USAGE.snapshot ?? '');
      const phase = bool(values.before) ? 'before' : 'after';
      return { method: 'snapshot', params: { action: toNumber(id, 'id'), phase } };
    }
    case 'screenshot': {
      const { values, positionals } = sub(argv, { full: { type: 'boolean' }, force: { type: 'boolean' } });
      atMost(positionals, 1, 'screenshot', 'one path');
      return {
        method: 'screenshot',
        params: { path: positionals[0] === undefined ? undefined : resolvePath(positionals[0]), full: bool(values.full), force: bool(values.force) },
      };
    }
    case 'console': {
      const { values, positionals } = sub(argv, { errors: { type: 'boolean' }, limit: { type: 'string' }, all: { type: 'boolean' } });
      atMost(positionals, 0, 'console');
      return { method: 'console', params: { errors: bool(values.errors), limit: toNumber(str(values.limit), '--limit'), all: bool(values.all) } };
    }
    case 'cookies':
    case 'storage': {
      const { values, positionals } = sub(argv, { reveal: { type: 'boolean' } });
      atMost(positionals, 0, command);
      return { method: command, params: { reveal: bool(values.reveal) } };
    }
    case 'tabs':
      return dispatchTabs(argv);
    case 'eval': {
      const { values, positionals } = sub(argv, { ref: { type: 'string' } });
      atMost(positionals, 1, 'eval', 'one expression');
      const expr = requirePositional(positionals, 0, 'expr', USAGE.eval ?? '');
      return { method: 'eval', params: { expr, ref: str(values.ref) } };
    }
    case 'replay': {
      const { values, positionals } = sub(argv, { yes: { type: 'boolean' } });
      atMost(positionals, 1, 'replay', 'one request id');
      const id = requirePositional(positionals, 0, 'requestId', USAGE.replay ?? '');
      return { method: 'replay', params: { id, yes: bool(values.yes) } };
    }
    case 'allow': {
      const { values } = sub(argv, { write: { type: 'string' }, upload: { type: 'string' }, file: { type: 'string' }, host: { type: 'string' } });
      return {
        method: 'allow',
        params: {
          write: splitList(str(values.write)),
          upload: splitList(str(values.upload))?.map((p) => resolvePath(p)),
          file: splitList(str(values.file))?.map((p) => resolvePath(p)),
          host: splitList(str(values.host)),
        },
      };
    }
    case 'approve':
    case 'deny': {
      const { positionals } = sub(argv, {});
      const id = command === 'deny' ? requirePositional(positionals, 0, 'id', USAGE.deny ?? '') : positionals[0];
      if (id !== undefined && policy.loadPolicy().approveWrites) requirePerson(`${command} ${id}`);
      return { method: 'approve', params: { id, deny: command === 'deny' } };
    }
    case 'export': {
      const { values, positionals } = sub(argv, { bodies: { type: 'boolean' }, reveal: { type: 'boolean' }, force: { type: 'boolean' } });
      atMost(positionals, 2, 'export', 'a format and a path');
      const format = requirePositional(positionals, 0, 'format', USAGE.export ?? '');
      return {
        method: 'export',
        params: {
          format,
          path: positionals[1] === undefined ? undefined : resolvePath(positionals[1]),
          bodies: bool(values.bodies),
          reveal: bool(values.reveal),
          force: bool(values.force),
        },
      };
    }
    default:
      throw new UsageError(`unknown command "${command}"\n\n${TOP_LEVEL_HELP}`);
  }
}

function dispatchRecord(sub_: string, argv: string[]): Dispatch {
  if (sub_ === 'start') {
    const { values, positionals } = sub(argv, {
      continue: { type: 'string' },
      at: { type: 'string' },
    });
    atMost(positionals, 1, 'record start', 'one address');
    return {
      method: 'recordStart',
      params: { url: positionals[0], continue: str(values.continue), at: toNumber(str(values.at), '--at') },
    };
  }
  if (sub_ === 'stop') {
    const { values, positionals } = sub(argv, { save: { type: 'string' } });
    atMost(positionals, 0, 'record stop');
    const save = str(values.save);
    return { method: 'recordStop', params: { save: save === undefined ? undefined : resolveFlowRef(save) } };
  }
  throw new UsageError(`unknown "record ${sub_}"\nusage: ${USAGE['record start']}\n       ${USAGE['record stop']}`);
}

function dispatchFlow(sub_: string, argv: string[]): Dispatch {
  if (sub_ === 'save') {
    const { values, positionals } = sub(argv, {
      from: { type: 'string' },
      to: { type: 'string' },
      name: { type: 'string' },
    });
    atMost(positionals, 1, 'flow save', 'one name');
    const file = resolveFlowRef(requirePositional(positionals, 0, 'file', USAGE['flow save'] ?? ''));
    return {
      method: 'flowSave',
      params: {
        file: resolvePath(file),
        from: toNumber(str(values.from), '--from'),
        to: toNumber(str(values.to), '--to'),
        name: str(values.name),
      },
    };
  }
  if (sub_ === 'run') {
    const { values, positionals } = sub(argv, {
      from: { type: 'string' },
      param: { type: 'string', multiple: true },
    });
    atMost(positionals, 1, 'flow run', 'one name; parameters go as --param k=v');
    const file = resolveFlowRef(requirePositional(positionals, 0, 'file', USAGE['flow run'] ?? ''));
    return {
      method: 'flowRun',
      params: {
        file: resolvePath(file),
        from: toNumber(str(values.from), '--from'),
        params: parseKeyValues(list(values.param), '--param'),
      },
    };
  }
  if (sub_ === 'link') {
    const { values, positionals } = sub(argv, {
      param: { type: 'string', multiple: true },
      from: { type: 'string' },
      to: { type: 'string' },
    });
    atMost(positionals, 1, 'flow link', 'one name; parameters go as --param k=v');
    const ref = requirePositional(positionals, 0, 'file', USAGE['flow link'] ?? '');
    // A bare name links the routine `routine run` would run, so the recipe
    // lands next to the file that will use it (routine dirs, RASTRO_FLOWS).
    const file = flowFileFor(ref);
    return {
      method: 'flowLink',
      params: {
        file: resolvePath(file),
        params: parseKeyValues(list(values.param), '--param'),
        from: toNumber(str(values.from), '--from'),
        to: toNumber(str(values.to), '--to'),
      },
    };
  }
  if (sub_ === 'export') {
    const { values, positionals } = sub(argv, { out: { type: 'string' }, playwright: { type: 'boolean' } });
    atMost(positionals, 1, 'flow export', 'one name');
    const file = requirePositional(positionals, 0, 'file', USAGE['flow export'] ?? '');
    const out = str(values.out);
    return {
      method: 'flowExport',
      params: { file: resolveFlowRef(file), out: out === undefined ? undefined : resolvePath(out), format: 'playwright' },
    };
  }
  if (sub_ === 'import') {
    const { positionals } = sub(argv, {});
    atMost(positionals, 2, 'flow import', 'two files');
    const file = requirePositional(positionals, 0, 'chrome.json', USAGE['flow import'] ?? '');
    const out = requirePositional(positionals, 1, 'out.yaml', USAGE['flow import'] ?? '');
    return { method: 'flowImport', params: { file: resolvePath(file), out: resolvePath(out) } };
  }
  throw new UsageError(`unknown "flow ${sub_}"`);
}

/** Whether the user named a session, as opposed to getting the default. A
 * routine's own `session:` only yields to an explicit choice. */
function sessionIsExplicit(argv: string[]): boolean {
  return argv.includes('-s') || argv.includes('--session') || process.env.RASTRO_SESSION !== undefined;
}

function showRoutine(name: string, json: boolean): void {
  const routine = routines.findRoutine(name);
  const run = routines.lastRun(routine.name);
  if (json) {
    printJson({ ...routine, lastRun: run ?? null });
    return;
  }
  const lines = [
    `${routine.name} · ${routine.tool.effect} · ${routine.verified ? 'verified' : 'unverified'} · ${routine.trusted ? 'trusted' : 'not trusted'}`,
    routine.tool.description,
    `file: ${routine.file}`,
  ];
  if (routine.tool.session) lines.push(`session: ${routine.tool.session}`);
  if (routine.tool.allowWrite) lines.push(`allow write: ${routine.tool.allowWrite.join(', ')}`);
  if (routine.tool.allowUpload) lines.push(`allow upload: ${routine.tool.allowUpload.join(', ')}`);
  if (routine.tool.login) lines.push(`login: ${routine.tool.login}`);
  const link = routines.describeLink(routine.link);
  if (link) lines.push(`${link} (${routine.link!.file})`);
  for (const w of routine.link?.recipe?.warnings ?? []) lines.push(`link warning: ${w}`);
  for (const [param, def] of Object.entries(routine.flow.params ?? {})) {
    const source = def.from !== undefined ? ` (from ${def.from}, not supplied by the caller)` : '';
    const type = def.enum ? def.enum.join('|') : (def.type ?? 'string');
    const optional = def.default !== undefined ? ` = ${def.default}` : '';
    lines.push(`param ${param}: ${type}${optional}${source}${def.description ? ` — ${def.description}` : ''}`);
  }
  for (const w of routine.warnings) lines.push(`warning: ${w}`);
  if (run) lines.push(`last run: ${run.at} ${run.ok ? 'ok' : `failed (${run.reason ?? ''})`} via ${run.engine}`);
  console.log(lines.join('\n'));
}

/** Shows what a routine can do and records that a person accepted it. */
function trustRoutine(argv: string[]): void {
  const { values, positionals } = sub(argv, { revoke: { type: 'boolean' } });
  const routine = routines.findRoutine(requirePositional(positionals, 0, 'name', USAGE['routine trust'] ?? ''));
  if (bool(values.revoke)) {
    routines.revokeTrust(routine);
    console.log(`${routine.name}: no longer trusted`);
    return;
  }
  const review = routines.reviewRoutine(routine);
  requirePerson(`trust ${routine.name}`, review.lines);
  review.grant();
  console.log(`${routine.name}: trusted. Any edit to it asks again`);
}

function listRoutines(json: boolean): void {
  const catalog = routines.loadRoutines();
  if (json) {
    printJson(catalog);
    return;
  }
  const lines: string[] = [];
  for (const r of catalog.routines) {
    const link = routines.describeLink(r.link);
    lines.push(`${r.name}  ${r.tool.effect}  ${r.verified ? 'verified' : 'unverified'}${r.trusted ? '  trusted' : ''}${link ? `  ${link}` : ''}  ${r.tool.description}`);
    for (const w of r.warnings) lines.push(`  warning: ${w}`);
  }
  if (catalog.routines.length === 0) lines.push('no routines (a flow becomes one with a tool: block)');
  for (const p of catalog.problems) lines.push(`problem: ${p.name} (${p.file}): ${p.error}`);
  for (const s of catalog.shadowed) lines.push(`shadowed: ${s.file} by ${s.by}`);
  console.log(lines.join('\n'));
}

/** A bare name means the routine `routine run` would run, else a flow file. */
function flowFileFor(ref: string): string {
  try {
    return ref.includes('/') || /\.ya?ml$/i.test(ref) ? resolveFlowRef(ref) : routines.findRoutine(ref).file;
  } catch {
    return resolveFlowRef(ref);
  }
}

/**
 * `flow emit`: the flow's linked recipe as a standalone client. Runs in the
 * CLI: the recipe and the flow are files, and nothing here needs a browser.
 * Only a fresh recipe is emitted; an unverified one is emitted with a warning
 * in the file and in the answer.
 */
function emitFlow(args: string[], json: boolean): void {
  const { values, positionals } = sub(args, { lang: { type: 'string' }, out: { type: 'string' } });
  const lang = str(values.lang) ?? 'ts';
  if (lang !== 'ts' && lang !== 'py') throw new UsageError(`--lang expects ts or py, got "${lang}"`);
  const flowFile = resolvePath(flowFileFor(requirePositional(positionals, 0, 'name', USAGE['flow emit'] ?? '')));
  if (!existsSync(flowFile)) throw new RastroError(`no flow ${flowFile}`);
  const link = routines.readLink(flowFile, routines.contentHash(readFileSync(flowFile, 'utf8')));
  if (!link) throw new RastroError(`${basename(flowFile)} is not linked`, `run: rastro flow link ${basename(flowFile).replace(/\.ya?ml$/i, '')} --param ...`);
  if (link.state === 'invalid') throw new RastroError(`the recipe cannot be read: ${link.error ?? ''}`, `fix ${link.file} or link again`);
  if (link.state === 'stale') throw new RastroError('the recipe is stale: the flow changed since it was linked', 'run flow link again, then emit');
  const recipe = link.recipe!;
  const { params } = routines.parseFlow(readFileSync(flowFile, 'utf8'));
  const out = str(values.out) === undefined ? join(dirname(link.file), routines.clientFileName(recipe.flow, lang)) : resolvePath(str(values.out)!);
  writePrivateFile(out, routines.emitClient(recipe, lang as EmitLang, { source: basename(link.file), verified: link.verified, ...(params ? { params } : {}) }), { replace: true });

  const env = Object.values(routines.envVars(recipe));
  const paginated = recipe.requests.filter((r) => r.paginate).map((r) => r.id);
  const data = { file: out, lang, flow: recipe.flow, verified: link.verified, params: recipe.params, env, paginated, warnings: recipe.warnings ?? [] };
  if (json) {
    printJson(data);
    return;
  }
  const lines = [`emitted ${out}`, `params: ${recipe.params.length > 0 ? recipe.params.join(', ') : 'none'}`];
  if (env.length > 0) lines.push(`from the environment (keyring params): ${env.join(', ')}`);
  if (paginated.length > 0) lines.push(`follows pages: ${paginated.join(', ')}`);
  lines.push('session: pass a Cookie header (--cookie / $COOKIE) or a Rastro cookies.json (--cookie-file / $RASTRO_COOKIES)');
  if (!link.verified) lines.push(`warning: the recipe is not verified yet; run the routine in the browser with other values`);
  for (const w of recipe.warnings ?? []) lines.push(`link warning: ${w}`);
  console.log(lines.join('\n'));
}

function printError(err: unknown, json = false): number {
  const usage = err instanceof UsageError;
  const message = err instanceof Error ? err.message : String(err);
  const hint = err instanceof RastroError ? err.hint : undefined;
  console.error(`error: ${message}`);
  if (hint) console.error(`hint: ${hint}`);
  if (json) {
    const error: { kind: 'usage' | 'runtime'; message: string; hint?: string } = { kind: usage ? 'usage' : 'runtime', message };
    if (hint) error.hint = hint;
    console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ok: false, error }));
  }
  return usage ? 2 : 1;
}

/** Applies the output contract: text vs --json, and the 4 KB spill-to-file rule. */
function printResult(session: string, command: string, json: boolean, result: { text: string; data: unknown }): void {
  if (json) {
    printJson(result.data, (result.data as { ok?: unknown } | null)?.ok !== false);
    return;
  }
  const bytes = Buffer.byteLength(result.text, 'utf8');
  if (bytes <= MAX_INLINE_BYTES) {
    console.log(result.text);
    return;
  }
  const paths = sessionPaths(session);
  ensurePrivateDir(paths.out);
  const fileName = `${command}-${new Date().toISOString().replace(/:/g, '-')}.txt`;
  const filePath = join(paths.out, fileName);
  writePrivateFile(filePath, result.text, { replace: true });
  const lines = result.text.split('\n');
  console.log(`output written to ${filePath} (${lines.length} lines)`);
  console.log(lines.slice(0, 20).join('\n'));
}

/** Closes the browser, and cleans the trace even of a session that ended by
 * itself: one that was killed or went idle still holds its credentials. */
async function closeSession(session: string, keepRaw: boolean | undefined): Promise<{ text: string; data: unknown }> {
  try {
    // Cleaning a long trace takes longer than closing a browser.
    return await call(session, 'close', { keepRaw }, { spawn: false, timeoutMs: CLOSE_MS });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ECONNREFUSED') throw err;
    const { closeTrace } = await import('../store/at-rest.ts');
    const { text, data } = closeTrace(sessionPaths(session), keepRaw === undefined ? {} : { keepRaw });
    const rest = text.replace(/^closed/, '');
    return { text: `session ${session} is not running${rest}`, data: { session, running: false, ...(data as object) } };
  }
}

/**
 * Stops a daemon without asking it nicely. `close` goes through the same
 * serialised queue as every other request, so it cannot reach a daemon that is
 * wedged — which is precisely when you need it gone. This reads the pid file
 * and signals the process directly.
 */
function killDaemon(session: string, force: boolean): string {
  const paths = sessionPaths(session);
  if (!existsSync(paths.pid)) {
    rmSync(paths.socket, { force: true });
    return `no daemon for ${session}`;
  }
  const pid = Number(readFileSync(paths.pid, 'utf8').trim());
  if (!Number.isInteger(pid) || pid <= 1) throw new RastroError(`unreadable pid file for ${session}`, paths.pid);

  try {
    process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
    // The process is already gone; the files it should have removed are not.
    rmSync(paths.socket, { force: true });
    rmSync(paths.pid, { force: true });
    return `daemon ${String(pid)} was already gone; cleaned up ${session}`;
  }
  return force
    ? `killed ${session} (pid ${String(pid)})`
    : `asked ${session} (pid ${String(pid)}) to stop; --force if it does not`;
}

/**
 * Profile commands run in the CLI: listing reads other browsers' files and
 * binding only writes the session's `profile.json`, so neither needs the
 * daemon. Binding is refused while the session runs, because the profile is
 * a property of the browser process it already launched.
 */
async function runProfile(session: string, args: string[], json: boolean): Promise<void> {
  const [action, ...refParts] = args;
  const paths = sessionPaths(session);
  if (action === 'list') {
    const profiles = discoverProfiles();
    const bound = loadBinding(paths);
    if (json) {
      const rows = profiles.map((p) => ({
        ref: p.ref,
        browser: p.browser.id,
        label: p.browser.label,
        profileDirectory: p.profileDirectory,
        profileName: p.profileName ?? null,
        userDataDir: p.userDataDir,
        installed: p.executable !== undefined,
        lock: inspectLock(p.userDataDir),
      }));
      printJson({ session, bound, profiles: rows });
    } else {
      console.log(formatProfiles(profiles, bound, session));
    }
    return;
  }
  if (action === undefined || action === 'show') {
    const bound = loadBinding(paths);
    if (json) printJson({ session, bound });
    else if (bound === null) console.log(`${session}: Rastro's own profile`);
    else console.log(`${session}: ${describeBinding(bound)} (${bound.userDataDir}) · ${describeAllowWrite(bound.allowWrite)} by default`);
    return;
  }
  if (action === 'use') {
    const { values, positionals } = sub(refParts, { 'allow-write': { type: 'string' } });
    const ref = positionals.join(' ').trim();
    if (ref === '') throw new UsageError(`missing profile\nusage: ${USAGE.profile}`);
    const allowWrite = splitList(str(values['allow-write']));
    const running = (await listSessions()).some((s) => s.session === session && s.state !== 'stopped');
    if (running) {
      throw new RastroError(`session ${session} is running`, `close it first (rastro -s ${session} close); the profile is fixed when the browser starts`);
    }
    const resolved = ref.toLowerCase() === OWN_PROFILE ? null : resolveProfileRef(ref);
    if (resolved === null && allowWrite !== undefined) {
      throw new UsageError(`--allow-write is saved with a borrowed profile; for Rastro's own profile pass it to open\nusage: ${USAGE.profile}`);
    }
    const binding = resolved === null ? null : { ...resolved, ...(allowWrite !== undefined ? { allowWrite } : {}) };
    ensurePrivateDir(paths.root);
    saveBinding(paths, binding);
    if (json) {
      printJson({ session, bound: binding });
      return;
    }
    if (binding === null) {
      console.log(`${session}: back on Rastro's own profile`);
      return;
    }
    const lock = inspectLock(binding.userDataDir);
    const note =
      lock.state === 'held' && !lock.byRastro
        ? `\n${binding.label} is open right now (pid ${String(lock.pid)}): close it completely before rastro open`
        : '';
    console.log(
      `${session}: ${describeBinding(binding)} · ${describeAllowWrite(binding.allowWrite)} by default — ${binding.label} must be closed while this session runs${note}`,
    );
    return;
  }
  throw new UsageError(`unknown "profile ${action}"\nusage: ${USAGE.profile}`);
}

/**
 * The vault lives entirely in the CLI process: no daemon, no session. A stored
 * value is only ever read again inside the daemon while a flow resolves a
 * `secret:` parameter, which is why there is no plain `get` here.
 */
function runSecret(args: string[], json: boolean): void {
  const { values, positionals } = sub(args, { host: { type: 'string' }, stdin: { type: 'boolean' }, reveal: { type: 'boolean' } });
  const [action, name, extra] = positionals;
  const reveal = values.reveal === true;
  const hosts = splitList(str(values.host));

  if (action === 'list') {
    const names = secretList();
    if (json) printJson(names);
    else {
      for (const entry of names) {
        const bound = secretUse.boundHosts(entry);
        console.log(bound === undefined ? entry : `${entry} · only for ${bound.join(', ')}`);
      }
    }
    return;
  }

  if (action === undefined || name === undefined) {
    throw new RastroError(`usage: ${USAGE.secret ?? 'rastro secret set|list|rm <name>'}`);
  }

  if (action === 'set') {
    // A value on the command line would land in shell history and in any
    // agent transcript, which is the whole thing this command exists to avoid.
    if (extra !== undefined) {
      throw new RastroError('the value cannot be passed as an argument', `run: rastro secret set ${name}`);
    }
    if (hosts) secretUse.assertSites(hosts);
    // Asked for only when there is somewhere to keep it.
    secretGet(name);
    secretSet(name, values.stdin === true ? readPiped() : readSecretInteractively(`value for ${name}`, ['secret', 'set', name, ...(hosts ? ['--host', hosts.join(',')] : [])]));
    if (hosts) secretUse.bindSecret(name, hosts);
    const bound = secretUse.boundHosts(name);
    if (json) printJson({ name, stored: true, hosts: bound ?? null });
    else console.log(bound ? `stored ${name} · only for ${bound.join(', ')}` : `stored ${name} · not tied to a site: rastro secret bind ${name} --host <site>`);
    return;
  }

  if (action === 'bind') {
    if (!hosts || extra !== undefined) throw new UsageError(`bind needs the sites it is for\nusage: ${USAGE.secret!}`);
    secretUse.assertSites(hosts);
    if (secretGet(name) === null) throw new RastroError(`no secret ${name}`, `rastro secret set ${name} --host ${hosts.join(',')}`);
    const before = secretUse.boundHosts(name);
    requirePerson(`tie ${name} to ${hosts.join(', ')}`, before ? [`until now: ${before.join(', ')}`] : []);
    secretUse.bindSecret(name, hosts);
    if (json) printJson({ name, hosts });
    else console.log(`${name} · only for ${hosts.join(', ')}`);
    return;
  }

  if (action === 'rm') {
    const removed = secretRemove(name);
    if (json) printJson({ name, removed });
    else console.log(removed ? `removed ${name}` : `no secret ${name}`);
    return;
  }

  if (action === 'get') {
    if (!reveal) throw new RastroError('refusing to print a secret', 'add --reveal if you really mean it (human use only)');
    policy.assertMethodAllowed(policy.loadPolicy(), 'secret', { reveal });
    const value = secretGet(name);
    if (value === null) throw new RastroError(`no secret ${name}`);
    if (json) printJson({ name, value });
    else console.log(value);
    return;
  }

  throw new RastroError(`unknown secret subcommand "${action}"`, USAGE.secret);
}

/** `flow --help` has no usage line of its own: the ones of its subcommands. */
function family(command: string): string | undefined {
  const lines = Object.entries(USAGE).filter(([key]) => key.startsWith(`${command} `)).map(([, usage]) => usage);
  return lines.length === 0 ? undefined : lines.join('\n       ');
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const { session, json, help, version, rest } = parseGlobalFlags(argv);

  if (version) {
    if (json) printJson({ version: VERSION });
    else console.log(VERSION);
    return;
  }

  const [command, ...allArgs] = rest;
  const args = allArgs;

  if (help || command === undefined) {
    const two = `${command ?? ''} ${args[0] ?? ''}`;
    const usage = USAGE[two] ?? (command === undefined ? undefined : (USAGE[command] ?? family(command)));
    if (usage !== undefined) {
      console.log(`usage: ${usage}`);
    } else {
      console.log(TOP_LEVEL_HELP);
    }
    return;
  }

  if ((command === 'record' || command === 'flow' || command === 'routine' || command === 'flood') && (args[0] === undefined || args.includes('-h') || args.includes('--help'))) {
    const key = args[0] === undefined ? command : `${command} ${args[0]}`;
    console.log(`usage: ${USAGE[key] ?? USAGE[command] ?? family(command) ?? TOP_LEVEL_HELP}`);
    return;
  }

  if (command === 'kill') {
    try {
      const message = killDaemon(session, args.includes('--force'));
      if (json) printJson({ session, message });
      else console.log(message);
    } catch (err) {
      process.exitCode = printError(err, json);
    }
    return;
  }

  if (command === 'secret' || command === 'approve' || command === 'deny') policy = await import('../security/policy.ts');
  if (command === 'secret') secretUse = await import('../security/secret-use.ts');

  if (command === 'secret') {
    try {
      runSecret(args, json);
    } catch (err) {
      process.exitCode = printError(err, json);
    }
    return;
  }

  if (command === 'flood') {
    try {
      const { runFloodCommand } = await import('./flood.ts');
      await runFloodCommand(session, args, json, argv);
    } catch (err) {
      process.exitCode = printError(err, json);
    }
    return;
  }

  if (command === 'gc' || command === 'purge') {
    try {
      // Loaded here only: it brings SQLite, which no other command needs, and
      // with it a warning about Node that is not for whoever runs the command.
      process.removeAllListeners('warning');
      process.on('warning', (w) => {
        if (w.name !== 'ExperimentalWarning') console.error(`${w.name}: ${w.message}`);
      });
      const { runGc, runPurge } = await import('./clean.ts');
      const { text, data } = command === 'gc' ? await runGc(args) : await runPurge(args);
      if (json) printJson(data);
      else console.log(text);
    } catch (err) {
      process.exitCode = printError(err, json);
    }
    return;
  }

  if (command === 'profiles' || command === 'profile') {
    try {
      await runProfile(session, command === 'profiles' ? ['list'] : args, json);
    } catch (err) {
      process.exitCode = printError(err, json);
    }
    return;
  }

  if (command === 'status') {
    const sessions = await listSessions();
    let current = sessions.find((s) => s.session === session);
    if (current === undefined) {
      current = { session, state: 'stopped' as const };
      sessions.push(current);
    }
    if (json) {
      printJson(sessions);
    } else {
      for (const s of sessions) {
        console.log(`${s.session}: ${s.state}`);
      }
    }
    return;
  }

  if (command === 'close') {
    try {
      const { values, positionals } = sub(args, { 'keep-raw': { type: 'boolean' } });
      atMost(positionals, 0, 'close');
      const keepRaw = bool(values['keep-raw']);
      printResult(session, command, json, await closeSession(session, keepRaw));
    } catch (err) {
      process.exitCode = printError(err, json);
    }
    return;
  }

  if (command === 'flow' || command === 'routine') routines = await loadRoutineModules();

  if (command === 'flow' && args[0] === 'emit') {
    try {
      emitFlow(args.slice(1), json);
    } catch (err) {
      process.exitCode = printError(err, json);
    }
    return;
  }

  if (command === 'routine' && (args[0] === 'list' || args[0] === 'show' || args[0] === 'trust')) {
    try {
      if (args[0] === 'trust') trustRoutine(args.slice(1));
      else if (args[0] === 'list') listRoutines(json);
      else showRoutine(requirePositional(args, 1, 'name', USAGE['routine show'] ?? ''), json);
    } catch (err) {
      process.exitCode = printError(err, json);
    }
    return;
  }

  if (command === 'mcp') {
    let routines: string | undefined;
    let routinesOnly: boolean | undefined;
    let http: { host?: string; port?: number } | undefined;
    const limits: McpLimits = {};
    try {
      const { values } = sub(args, {
        routines: { type: 'string' },
        'routines-only': { type: 'boolean' },
        http: { type: 'boolean' },
        host: { type: 'string' },
        port: { type: 'string' },
        'allow-write': { type: 'string' },
        'allow-hosts': { type: 'string' },
        'allow-upload': { type: 'string' },
        'allow-file': { type: 'string' },
        'allow-profile': { type: 'string' },
      });
      const flags = { allowWrite: 'allow-write', allowHosts: 'allow-hosts', allowUpload: 'allow-upload', allowFiles: 'allow-file', profiles: 'allow-profile' } as const;
      for (const [key, flag] of Object.entries(flags) as [keyof McpLimits, string][]) {
        const given = splitList(str(values[flag]));
        if (given !== undefined) limits[key] = given;
      }
      routines = str(values.routines);
      routinesOnly = bool(values['routines-only']);
      if (routines !== undefined && routines !== 'tools' && routines !== 'catalog' && routines !== 'off') {
        throw new UsageError(`--routines expects tools, catalog or off, got "${routines}"`);
      }
      const host = str(values.host);
      const portText = str(values.port);
      if (!bool(values.http) && (host !== undefined || portText !== undefined)) {
        throw new UsageError(`--host and --port need --http\nusage: ${USAGE.mcp}`);
      }
      if (bool(values.http)) {
        http = {};
        if (host !== undefined) http.host = host;
        if (portText !== undefined) {
          const port = Number(portText);
          if (!/^\d+$/.test(portText) || port > 65535) throw new UsageError(`--port expects a number from 0 to 65535, got "${portText}"`);
          http.port = port;
        }
      }
    } catch (err) {
      process.exitCode = printError(err, json);
      return;
    }
    try {
      type McpOpts = { limits: McpLimits; routines?: 'tools' | 'catalog' | 'off'; routinesOnly?: boolean; http?: { host?: string; port?: number } };
      // Not a literal specifier: avoids a compile-time dependency on a module
      // owned by src/engine's parallel build (src/mcp/server.ts). The extension
      // has to track this file's own: `.ts` unbuilt, `.js` once shipped.
      const ext = import.meta.filename.endsWith('.ts') ? '.ts' : '.js';
      const specifier = new URL(`../mcp/server${ext}`, import.meta.url).href;
      const mod = (await import(specifier)) as {
        runMcpServer: (opts: McpOpts) => Promise<void>;
      };
      const opts: McpOpts = { limits };
      if (routines !== undefined) opts.routines = routines as 'tools' | 'catalog' | 'off';
      if (routinesOnly) opts.routinesOnly = true;
      if (http) opts.http = http;
      await mod.runMcpServer(opts);
    } catch (err) {
      console.error(`error: mcp server unavailable: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
    return;
  }

  try {
    let target: Dispatch;
    // `open` keeps its own: there it is the session's default.
    const { args, timeoutMs: actionTimeoutMs } = command === 'open' ? { args: allArgs, timeoutMs: undefined } : takeTimeout(allArgs);
    if (command === 'record') {
      const [sub_, ...subArgs] = args;
      target = dispatchRecord(sub_ ?? '', subArgs);
    } else if (command === 'flow') {
      const [sub_, ...subArgs] = args;
      target = dispatchFlow(sub_ ?? '', subArgs);
    } else if (command === 'routine') {
      const [sub_, ...subArgs] = args;
      if (sub_ !== 'run') throw new UsageError(`unknown "routine ${sub_ ?? ''}"\nusage: ${USAGE.routine}`);
      const { values, positionals } = sub(subArgs, { param: { type: 'string', multiple: true }, engine: { type: 'string' } });
      const engine = str(values.engine) ?? 'auto';
      if (engine !== 'auto' && engine !== 'browser' && engine !== 'http') {
        throw new UsageError(`--engine expects auto, browser or http, got "${engine}"`);
      }
      atMost(positionals, 1, 'routine run', 'one name; parameters go as --param k=v');
      const routine = routines.findRoutine(requirePositional(positionals, 0, 'name', USAGE['routine run'] ?? ''));
      const runSession = sessionIsExplicit(argv) ? session : (routine.tool.session ?? session);
      const result = await routines.dispatchRoutine(routine, parseKeyValues(list(values.param), '--param') ?? {}, runSession, {
        engine: engine as EngineChoice,
        callFn: call,
        timeoutMs: Number(process.env.RASTRO_ROUTINE_TIMEOUT_MS) || 15 * 60_000,
      });
      printResult(runSession, command, json, result);
      if ((result.data as { ok?: boolean } | null)?.ok === false) process.exitCode = 1;
      return;
    } else {
      target = dispatch(command, args);
    }
    const method: RpcMethod = target.method;
    // A whole flow is given the time a routine is: the daemon would go on writing after the caller gave up.
    const wholeFlow = method === 'flowRun' || method === 'flowLink' || method === 'steps';
    if (method === 'wait' && actionTimeoutMs !== undefined) target.params.timeoutMs = actionTimeoutMs;
    // A wait may be longer than the time any other call is given.
    const waiting = method === 'wait' ? Number(target.params.timeoutMs ?? target.params.ms ?? 0) : 0;
    const callOptions: CallOptions =
      waiting > 60_000 ? { timeoutMs: waiting + 60_000 } : wholeFlow && !process.env.RASTRO_CALL_TIMEOUT_MS ? { timeoutMs: Number(process.env.RASTRO_ROUTINE_TIMEOUT_MS) || 15 * 60_000 } : {};
    if (actionTimeoutMs !== undefined) callOptions.actionTimeoutMs = actionTimeoutMs;
    const result = await call(session, method, target.params, callOptions);
    printResult(session, command, json, result);
    if ((result.data as { ok?: boolean } | null)?.ok === false) process.exitCode = 1;
  } catch (err) {
    process.exitCode = printError(err, json);
  }
}

main().catch((err: unknown) => {
  process.exitCode = printError(err, process.argv.includes('--json'));
});
