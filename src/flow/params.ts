// The values one run of a flow uses, and which of them came out of the
// keyring. One copy for the browser runner, the HTTP runner and the linker.

import { RastroError } from '../core/types.ts';
import { secretInAddress, type VaultUse } from '../security/secret-use.ts';
import { parseSecretRef, secretGet } from '../security/vault.ts';
import { referencedParams, stepKind, visitStepTexts, type Flow, type FlowStep, type StepKind } from './format.ts';

export interface RunValues {
  values: Record<string, string>;
  /** Params whose value must never be printed or kept. */
  secret: Set<string>;
  /** Params filled from the keyring, and with which entry. */
  vault: Map<string, VaultUse>;
}

/**
 * Runs in the daemon (or in the HTTP runner) on purpose: had the CLI looked
 * the secrets up, their values would travel as parameters and show up in the
 * argv of anything spawned in between. A missing entry throws here, before the
 * first step, rather than half-way through a login.
 */
export function resolveParamValues(flow: Flow, provided: Record<string, string> | undefined): RunValues {
  const declared = flow.params ?? {};
  const out: RunValues = { values: {}, secret: new Set(), vault: new Map() };
  for (const name of new Set([...Object.keys(declared), ...Object.keys(provided ?? {})])) {
    const def = Object.hasOwn(declared, name) ? declared[name]! : {};
    const given = provided !== undefined && Object.hasOwn(provided, name) ? provided[name] : undefined;
    const raw = given ?? def.from ?? def.default;
    if (def.secret === true) out.secret.add(name);
    if (raw === undefined) continue;
    const entry = parseSecretRef(raw);
    if (entry === null) {
      if (given === undefined && def.from !== undefined) throw new RastroError(`param ${name}: "${raw}" is not a secret reference`, 'use secret:<name>');
      out.values[name] = raw;
      continue;
    }
    const value = secretGet(entry);
    if (value === null) throw new RastroError(`param ${name}: no secret «${entry}» in the keyring`, `store it: rastro secret set ${entry}`);
    // Out of the keyring it is a secret whether or not the flow says so.
    out.secret.add(name);
    out.vault.set(name, { entry, declared: given === undefined });
    out.values[name] = value;
  }
  return out;
}

/** The stored secrets a text would put where it goes. */
export function vaultUses(text: string, vault: ReadonlyMap<string, VaultUse>): VaultUse[] {
  return referencedParams(text).flatMap((name) => vault.get(name) ?? []);
}

/** Steps that only look at the page: what they name is not sent anywhere. */
const LOOKS = new Set<StepKind>(['wait', 'assert', 'read', 'capture', 'tab']);

/** Before the first step: a stored secret goes in a field, never in an address,
 * a dialog's answer or a file name, nor as keys pressed wherever the focus is. */
export function assertSecretsInFields(steps: FlowStep[], vault: ReadonlyMap<string, VaultUse>): void {
  if (vault.size === 0) return;
  for (const step of steps) {
    const raw = step as unknown as Record<string, unknown>;
    const kind = stepKind(step);
    if (kind === 'if') {
      assertSecretsInFields(raw['then'] as FlowStep[], vault);
      assertSecretsInFields((raw['else'] as FlowStep[] | undefined) ?? [], vault);
      continue;
    }
    if (LOOKS.has(kind)) continue;
    const rest = { ...raw };
    delete rest['expect'];
    if (kind === 'fill' || kind === 'type' || kind === 'select') {
      delete rest['value'];
      delete rest['values'];
    }
    visitStepTexts(rest as unknown as FlowStep, (text) => {
      const use = vaultUses(text, vault)[0];
      if (use === undefined) return;
      if (kind === 'open' || kind === 'goto') throw secretInAddress(use.entry);
      if (kind === 'press') throw new RastroError(`the secret ${use.entry} would be pressed as keys, wherever the focus is: refused`, 'use fill or type, which name the field');
      throw new RastroError(`the secret ${use.entry} is used in a ${kind} step outside its value: refused`, 'a stored secret only goes in the value of fill, type or select');
    });
  }
}
