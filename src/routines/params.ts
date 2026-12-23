// Validates a routine's caller-supplied parameters against the flow's typed
// declarations. Runs in the daemon (the CLI and the generic MCP tool bypass
// any client-side schema) and again in the MCP server, where it also feeds the
// generated input schema. Values leave here as strings: that is all a flow
// substitutes.

import { isAbsolute, normalize } from 'node:path';
import { expandHome } from '../core/files.ts';
import { RastroError } from '../core/types.ts';
import { referencedParams, visitStepTexts, type Flow, type FlowParam } from '../flow/format.ts';
import { resolveParamValues, type RunValues } from '../flow/params.ts';
import { parseSecretRef } from '../security/vault.ts';

/** A parameter the caller supplies: not sourced from the keyring. */
export function isCallerParam(def: FlowParam): boolean {
  return def.from === undefined;
}

/** A caller parameter with neither a value source nor a default. */
export function isRequired(def: FlowParam): boolean {
  return isCallerParam(def) && def.default === undefined;
}

function coerce(name: string, def: FlowParam, raw: unknown): string {
  if (raw === null || typeof raw === 'object') {
    throw new RastroError(`param ${name}: expected a single value`);
  }
  const value = String(raw);
  const bad = (what: string): never => {
    throw new RastroError(`param ${name}: expected ${what}, got "${value}"`);
  };

  switch (def.type ?? 'string') {
    case 'integer':
      if (!/^-?\d+$/.test(value)) bad('an integer');
      break;
    case 'number':
      if (value.trim() === '' || !Number.isFinite(Number(value))) bad('a number');
      break;
    case 'boolean':
      if (value !== 'true' && value !== 'false') bad('true or false');
      break;
    case 'url': {
      let url: URL | undefined;
      try {
        url = new URL(value);
      } catch {
        bad('an http(s) URL');
      }
      if (url && url.protocol !== 'http:' && url.protocol !== 'https:') bad('an http(s) URL');
      break;
    }
    case 'path': {
      const expanded = expandHome(value);
      // A relative path would resolve against the daemon's cwd, which nobody
      // calling a tool can see or predict.
      if (!isAbsolute(expanded)) bad('an absolute path');
      return normalize(expanded);
    }
    case 'string':
      break;
  }

  if (def.enum && !def.enum.includes(value)) bad(`one of ${def.enum.join(', ')}`);
  return value;
}

/** Every supplied value checked against its declaration; an unknown name is a typo, never something to ignore. */
function coerceProvided(declared: Record<string, FlowParam>, provided: Record<string, unknown> | undefined, what: 'routine' | 'flow', opts: { declaredSecretsOnly?: boolean } = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, raw] of Object.entries(provided ?? {})) {
    if (!Object.hasOwn(declared, name)) {
      const known = Object.keys(declared).filter((k) => isCallerParam(declared[k]!));
      throw new RastroError(`unknown param ${name}`, known.length > 0 ? `this ${what} takes: ${known.join(', ')}` : `this ${what} takes no params`);
    }
    const def = declared[name]!;
    if (!isCallerParam(def)) {
      throw new RastroError(`param ${name} comes from the keyring and cannot be supplied`);
    }
    if (raw === undefined) continue;
    // The value of a stored secret is only known once the daemon has read the keyring.
    const stored = typeof raw === 'string' && parseSecretRef(raw) !== null;
    if (stored && opts.declaredSecretsOnly && def.secret !== true) {
      throw new RastroError(`param ${name} does not take a stored secret`, 'only a param the routine declares with secret: true does');
    }
    out[name] = stored ? raw : coerce(name, def, raw);
  }
  return out;
}

/**
 * The same check for a plain flow, which may use a param it never declared.
 * What is missing is the runner's to say: a run that starts half-way
 * (`--from`) does not need the params of the steps it skips.
 */
export function validateFlowParams(flow: Flow, provided: Record<string, unknown> | undefined): Record<string, string> {
  return flow.tool ? validateRoutineParams(flow, provided) : coerceProvided(paramsOfFlow(flow), provided, 'flow');
}

/** Declared params, plus those a hand-written flow only uses. */
export function paramsOfFlow(flow: Flow): Record<string, FlowParam> {
  const params: Record<string, FlowParam> = { ...flow.params };
  for (const step of flow.steps) {
    visitStepTexts(step, (text) => {
      for (const name of referencedParams(text)) if (!Object.hasOwn(params, name)) params[name] = {};
    });
  }
  return params;
}

/**
 * Checks `provided` against `flow.params` and returns the values to hand the
 * runner. Refuses unknown names, keyring-sourced names (the caller must not be
 * able to override a secret the routine resolves itself), invalid values and
 * missing required ones — all before the first step, never half-way through.
 */
export function validateRoutineParams(
  flow: Flow,
  provided: Record<string, unknown> | undefined,
  /** For a model calling a routine: it may name a stored secret only where the routine says one goes. */
  opts: { declaredSecretsOnly?: boolean } = {},
): Record<string, string> {
  const declared = flow.params ?? {};
  const out = coerceProvided(declared, provided, 'routine', opts);
  const missing = Object.entries(declared)
    .filter(([name, def]) => isRequired(def) && out[name] === undefined)
    .map(([name]) => name);
  if (missing.length > 0) {
    throw new RastroError(`missing param ${missing.join(', ')}`, 'supply it with --param name=value');
  }
  return out;
}

/**
 * Every value a run of `flow` uses: validated caller values for a routine (as
 * given for a plain flow), defaults, and keyring values. For the paths that do
 * not go through the browser runner (HTTP replay, the link compiler).
 */
export function resolveRunValues(flow: Flow, provided: Record<string, unknown>): RunValues {
  return resolveParamValues(flow, validateFlowParams(flow, provided));
}
