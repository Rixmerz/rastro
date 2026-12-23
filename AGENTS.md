# Working on Rastro

Rastro is a browser for AI agents: it shows a short view of the page, says in one
line what each action caused, and lets no write out without permission. An agent
decides from that line whether to repeat a payment, so a wrong line is worse than
a missing feature.

## Rules

1. **What did the server receive, and does the output say it?** Every promise in
   the README, the skill or a spec has a test that runs the whole path and checks
   what the fixture server got, or that executes the generated file. Asserting on
   the text a function returns is not enough.
2. **Known limits are printed.** `no effects`, `ok` and `done` mean everything was
   looked at. If something was cut, skipped, blocked or not seen, it gets a line.
3. **The page is hostile.** Titles, field names, methods, headers, file names and
   error messages are chosen by the page. They pass through `quote` or `sanitize`
   and the secret masking before they reach a terminal, a YAML file, generated
   code or a model.
4. **One function per rule.** Masking, "is this a write", "is this host allowed"
   and the HTTP replay each live in one place. Look for the existing one.
5. **The clock is the last resort.** Use Chromium's initiator chain, a request's
   state or an event before a time window. Tests await a condition, never a sleep.
6. **Limits are set by the person, not by the agent.** Nothing an agent can call
   widens its own permissions.
7. **Everything is in English**: code, comments, tests, fixtures, docs, commits.

Five questions before opening a pull request: What did the server receive, and
does the output say it? What if the response never arrives? Can the page choose
this text, and where does it end up? If something could not be seen or done, is
it said? Is there another copy of this rule?

## Map of `src/`

| Folder | What lives there |
|---|---|
| `cli/` | argument parsing, one RPC per command, exit codes |
| `mcp/` | the same operations as MCP tools, over stdio and HTTP |
| `daemon/` | one process per session, its socket, the client that starts it |
| `engine/` | the browser session, the write guard, the recorder of CDP events, and `runAction`, the path every action takes |
| `attribution/` | which request belongs to which action |
| `perception/` | the ARIA tree turned into a short view, `read`, locators |
| `format/` | every line that is printed |
| `store/` | the SQLite trace and the response bodies |
| `security/` | masking, the upload sandbox, the secret vault |
| `flow/`, `routines/` | recorded flows, and the ones exposed as typed tools |
| `link/` | a flow's writes as an HTTP recipe, and the clients generated from it |
| `flood/` | the scripted map of a whole site |
| `export/` | HAR, Perfetto, Playwright |

## Commands

```bash
pnpm install
pnpm typecheck && pnpm lint && pnpm test
pnpm test test/link.test.ts -t 'redirect'   # one file, one case
pnpm evals                                  # a real MCP client on the fixture site
pnpm smoke                                  # packs, installs and runs the package
```

Working from a clone needs Node 22.18 (TypeScript runs as is); the package needs
22.13. Tests use the Chromium that Rastro would find, or `RASTRO_CHROMIUM`. They
need no keyring, no IPv6 and no network. Chromium's sandbox does not start as
root: run the tests as a normal user.

`RASTRO_HOME`, `XDG_RUNTIME_DIR`, `XDG_CONFIG_HOME` and `XDG_DATA_HOME` move all
state, so a manual run does not touch your own sessions.

Larger changes start with a proposal in `openspec/changes/`; see
`openspec/config.yaml`. The version is written only in `package.json`, and
`node scripts/check-versions.mjs` checks the files that have to repeat it.
