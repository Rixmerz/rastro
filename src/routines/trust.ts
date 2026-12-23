// A person's word that a routine may run unattended. `verified` only says that
// a run of these bytes finished; `trusted` says somebody looked at where it
// writes and which secrets it uses. Content-addressed like `verified`: any edit
// to the routine or to the login flow it runs asks again.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveFlowRef } from '../core/paths.ts';
import { RastroError } from '../core/types.ts';
import { navigationHosts, parseFlow, type Flow } from '../flow/format.ts';
import { sanitize } from '../format/text.ts';
import { clipWrites, NO_POLICY, type Policy } from '../security/policy.ts';
import type { Routine } from './registry.ts';
import { contentHash, isVerified, markVerified, unmarkVerified } from './state.ts';

/**
 * Where a routine may write: what it declares, else the sites its steps open,
 * trimmed to the policy. One that says it only reads gets nothing it did not
 * declare, or `effect: read` would be a label anybody can put on anything.
 */
export function writeHosts(flow: Flow, values: Record<string, string>, policy: Policy): string[] {
  const tool = flow.tool!;
  return tool.allowWrite ?? (tool.effect === 'read' ? [] : clipWrites(policy, navigationHosts(flow.steps, values)));
}

/** A `login:` reference: a sibling of the routine first, then the usual lookup. */
export function resolveLoginFile(ref: string, routineFile: string): string {
  if (!ref.includes('/') && !/\.ya?ml$/i.test(ref)) {
    const sibling = join(dirname(routineFile), `${ref}.yaml`);
    if (existsSync(sibling)) return sibling;
  }
  return resolveFlowRef(ref);
}

/** The routine and its login flow as one thing: either changing changes it. */
function trustHash(text: string, loginText: string | undefined): string {
  return contentHash(`${contentHash(text)} ${loginText === undefined ? 'no login' : contentHash(loginText)}`);
}

/** Judges the very bytes about to run, not what a listing read earlier. */
export function assertTrustedText(name: string, text: string, loginText: string | undefined): void {
  if (isVerified(trustHash(text, loginText), 'trusted')) return;
  throw new RastroError(`routine ${name} is not trusted: nobody has approved this version of it`, `the person can review and approve it: rastro routine trust ${name}`);
}

export function assertTrusted(routine: Routine): void {
  const { text, loginText } = textsOf(routine);
  assertTrustedText(routine.name, text, loginText);
}

function textsOf(routine: { file: string; tool: { login?: string } }): { text: string; loginText?: string } {
  const text = readFileSync(routine.file, 'utf8');
  if (routine.tool.login === undefined) return { text };
  return { text, loginText: readFileSync(resolveLoginFile(routine.tool.login, routine.file), 'utf8') };
}

export function isTrusted(routine: Routine): boolean {
  try {
    const { text, loginText } = textsOf(routine);
    return isVerified(trustHash(text, loginText), 'trusted');
  } catch {
    return false; // its login flow is missing: it could not run either
  }
}

/** A recipe is trusted by its own bytes: `flow link` writes a new one at any time. */
export function isRecipeTrusted(hash: string): boolean {
  return isVerified(hash, 'trusted');
}

export interface TrustReview {
  lines: string[];
  /** Records the trust in exactly the bytes the lines describe. */
  grant(): void;
}

function secretsOf(flow: Flow): string[] {
  return Object.values(flow.params ?? {}).flatMap((p) => (p.from === undefined ? [] : [p.from.replace(/^secret:/, '')]));
}

/** What a person needs to see before saying yes. */
export function reviewRoutine(routine: Routine): TrustReview {
  const { text, loginText } = textsOf(routine);
  const flow = parseFlow(text);
  const tool = flow.tool!;
  const login = loginText === undefined ? undefined : parseFlow(loginText);
  const hosts = navigationHosts(flow.steps, {});
  const writes = writeHosts(flow, {}, NO_POLICY);
  const secrets = [...new Set([...secretsOf(flow), ...(login ? secretsOf(login) : [])])];
  const line = (label: string, values: string[]): string => `${label}: ${values.map((v) => sanitize(v, 200)).join(', ') || 'none'}`;
  const lines = [
    `${routine.name}: ${sanitize(tool.description, 200)}`,
    `file: ${routine.file} (${String(statSync(routine.file).size)} bytes, ${String(flow.steps.length)} steps)`,
    `effect: ${tool.effect}`,
    line('opens', hosts),
    line('may write to', writes),
    line('may upload from', tool.allowUpload ?? []),
    line('uses secrets', secrets),
  ];
  if (login) lines.push(`logs in with: ${tool.login!} (${[...navigationHosts(login.steps, {}), ...(login.tool?.allowWrite ?? [])].join(', ')})`);
  const recipe = routine.link?.state === 'fresh' ? routine.link : undefined;
  if (recipe) lines.push(line('replays over http to', [...new Set(recipe.recipe!.requests.map((r) => (URL.canParse(r.url) ? new URL(r.url).host : r.url)))]));
  return {
    lines,
    grant: () => {
      markVerified(trustHash(text, loginText), routine.file, 'trusted');
      if (recipe?.hash !== undefined) markVerified(recipe.hash, recipe.file, 'trusted');
    },
  };
}

export function revokeTrust(routine: Routine): void {
  const { text, loginText } = textsOf(routine);
  unmarkVerified(trustHash(text, loginText), 'trusted');
  if (routine.link?.hash !== undefined) unmarkVerified(routine.link.hash, 'trusted');
}
