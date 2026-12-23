# Tasks

Each one is checked with the test that proves it.

- [x] Attribution by initiator, late effects, messages and storage in the line: `test/effects.test.ts`, `test/attribute.test.ts`
- [x] One guard for the whole browser, rules, policy, approval of a write: `test/guard.test.ts`, `test/rules.test.ts`, `test/policy.test.ts`
- [x] Masking at the daemon's exit and in every file: `test/masking.test.ts`, `test/redact.test.ts`
- [x] Secrets tied to a site, nothing left in the trace after closing: `test/secret-use.test.ts`, `test/at-rest.test.ts`
- [x] Actions, values, dialogs, downloads, waits and steps: `test/surface-actions.test.ts`, `test/surface-behaviour.test.ts`, `test/surface-cli.test.ts`
- [x] Cancellation, deadlines, recovery, size limits: `test/reliability.test.ts`, `test/retention.test.ts`
- [x] MCP tools, sessions of each client, bounded answers: `test/mcp.test.ts`, `test/mcp-stdio.test.ts`, `test/answers.test.ts`
- [x] Settings, attach, page tools, report, doctor: `test/settings.test.ts`, `test/attach.test.ts`, `test/page-tools.test.ts`, `test/platform.test.ts`
- [x] Recording, running, checking and exporting flows: `test/flows-engine.test.ts`, `test/flow.test.ts`
- [x] Recipes trusted by comparison, one engine for replay and clients: `test/recorded-runs.test.ts`, `test/replay-battery.test.ts`, `test/recipe-changes.test.ts`, `test/link-live.test.ts`
- [x] Coverage, danger and life of a flood: `test/flood-coverage.test.ts`, `test/flood-life.test.ts`
- [x] Commands, variables and links of the documentation, and the README's session: `test/docs.test.ts`, `test/readme.test.ts`
