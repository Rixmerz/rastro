# Secret vault and a default home for flows

## Why

A flow that needs a password forces the user to put it on the command line
(`rastro fill e19 "$(cat file)" --secret`). That has three problems: the
friction of inventing a file for each credential, the value ending up in the
shell history or the session transcript, and a flow that is not reusable
because it carries the file's path.

Meanwhile `rastro flow save` demands an explicit path, so there is no place
where flows gather. Each one ends up in the directory the command was run from
and is never found again.

Both block the same thing: running a known flow again without rebuilding it by
hand.

## What Changes

- A **vault** of named secrets, backed by the system keyring (libsecret through
  `secret-tool`) and shared by every session: `rastro secret set|list|rm`.
  `set` asks for the value on the terminal without echo; with no terminal it
  opens one.
- **There is no `rastro secret get`.** Only the daemon reads the value, when it
  runs.
- Flow parameters accept the reference `secret:<name>`, which the daemon
  resolves against the vault. The value never goes through `argv`.
- `rastro flow save|run` accept a **bare name** as well as a path, resolved
  against `./.rastro/flows/` and then `~/.config/rastro/flows/`.

## Impact

- Affected specs: `write-safety` (vault, no `get`), `flow-recording`
  (`secret:` references and the home of flows).
- Affected code: `src/security/vault.ts` (new), `src/cli/prompt.ts` (new),
  `src/core/paths.ts`, `src/cli/main.ts`, `src/flow/format.ts`,
  `src/engine/flows.ts`.
- New environment dependency: the `secret-tool` binary and an unlocked keyring.
  Without them the vault commands fail with a hint; the rest of Rastro is
  unchanged.
- Threat model: with the keyring unlocked, any process of the user's session can
  read these values, like the browser's saved passwords. This is acceptable and
  documented.
