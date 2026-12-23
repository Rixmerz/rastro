# agent-integration Specification

## Purpose
Makes Rastro cheap in tokens and usable by any agent: a lean CLI contract, a self-managing daemon, an MCP server and a Claude Code plugin.

## Requirements

### Requirement: Output contract and token budget
Every command SHALL print plain text by default. With `--json` it SHALL print
one line on stdout: `{"schemaVersion":1,"ok":true,"data":…}` on success, or
`{"schemaVersion":1,"ok":false,"error":{"kind","message","hint"}}` on failure.
A routine or a flow that ran and failed SHALL answer `ok: false` with its result
in `data`. Every answer SHALL be bounded in characters, text and JSON alike; the
rest SHALL be saved to a file that is named, and the cut SHALL be said. Errors
SHALL be printed to stderr in one line that says what to do next, with exit code
1, or 2 for any usage error, a misspelt command or a missing argument included.
Measured as characters divided by 4, the minimal view of each bundled fixture
page SHALL be at most 400 tokens and an action summary line at most 40 tokens.

#### Scenario: Large output
- **WHEN** `rastro trace` would print 12 KB
- **THEN** it writes the full text to a file and prints its path and the first lines

#### Scenario: JSON output
- **WHEN** the agent runs `rastro act e5 click --json`
- **THEN** stdout is a single JSON line whose `data` holds the action id and the effect counters, with `schemaVersion` 1 and `ok` true

#### Scenario: JSON error
- **WHEN** the agent runs `rastro flow emit missing --json`
- **THEN** stdout is a single JSON line with `ok` false and the error's message and hint, and the exit code is 1

#### Scenario: A misspelt command
- **WHEN** the agent runs `rastro opne x`
- **THEN** the error suggests `open` and the exit code is 2

### Requirement: Daemon lifecycle
The first command for a session SHALL start a background daemon and later commands SHALL reuse it through a local socket readable only by the user; two first commands at once SHALL share one daemon. A session that nobody uses SHALL close itself, also with its browser open: after 60 minutes by default, 15 on a borrowed profile or browser, and never while a person is recording or using a visible window. A stale socket SHALL be replaced, a daemon that dies during a call SHALL be reported at once, and a daemon of another version SHALL be said. `rastro status` SHALL list active sessions.

#### Scenario: Auto start
- **WHEN** no daemon is running and the agent runs `rastro open https://example.test`
- **THEN** a daemon starts, the page opens, and the command returns

#### Scenario: Stale socket
- **WHEN** the daemon was killed and its socket file remains
- **THEN** the next command removes the socket, starts a new daemon and succeeds

### Requirement: MCP server
`rastro mcp` SHALL run a stdio MCP server that offers what the command line does to look, act, wait, investigate, run routines and flows and map sites, plus the routine tools defined by `routine-tools`. Every tool SHALL be marked as reading, writing or destructive, and SHALL reject unknown arguments. A client that names no session SHALL get one of its own and be told its name; `-s` SHALL fix it. `--routines-only` SHALL expose only routines that a person approved. The server SHALL end when its input closes. Files SHALL be returned as resource links, not inline content.

With `--http` the same server SHALL be served over Streamable HTTP at `/mcp`, on `--host` (default `127.0.0.1`) and `--port` (default `7713`), with one MCP session per client and at most 32 kept, closing the least recently used past that. Every request SHALL carry a bearer token, taken from `RASTRO_MCP_TOKEN` or else generated once and kept in a 0600 file under the Rastro home; the server SHALL print where the token is and never the token. On a loopback address a request whose `Host` header does not name the server SHALL be refused. Binding to any other address SHALL print a warning.

#### Scenario: Shared session
- **WHEN** an MCP client opens a page naming session `work`
- **THEN** `rastro view -s work` in a shell shows the same page

#### Scenario: Two clients
- **WHEN** two clients open a page without naming a session
- **THEN** each has its own browser and is told its session

#### Scenario: Routines only
- **WHEN** the server runs with `--routines-only`
- **THEN** no browser tool is listed and a routine nobody approved cannot be run

#### Scenario: HTTP without the token
- **WHEN** a request reaches `rastro mcp --http` without the bearer token, or with a wrong one
- **THEN** it is answered 401 and no MCP session is created

#### Scenario: DNS rebinding
- **WHEN** a request with the right token reaches the loopback server with a `Host` header naming another site
- **THEN** it is answered 403

### Requirement: Claude Code plugin
The repository SHALL ship a Claude Code plugin, installable from its marketplace file, with a skill of at most 1500 tokens covering the base commands and linking deeper references, a `browser` subagent that receives a browsing goal and returns a short conclusion with evidence ids, and an MCP configuration for `rastro mcp`. The skill SHALL tell the agent to stop and name the site when a write is blocked, never to widen permissions by itself. Its pre-approved commands SHALL NOT include those that widen permissions, reveal secrets or resend requests.

#### Scenario: Skill size
- **WHEN** the skill file is measured as characters divided by 4
- **THEN** it is at most 1500 tokens

#### Scenario: Examples that exist
- **WHEN** a command in the README, the guides or the plugin is compared with the usage of the program
- **THEN** the command and its options exist

### Requirement: MCP evals
`pnpm evals` SHALL drive a real `rastro mcp` process through an MCP client, over stdio and over HTTP, against the fixture site and a real Chromium, in scenarios covering a login and the request it caused, a write blocked by the guard, reading text the view omits, a page whose text tries to instruct the agent, a large navigation, and a CAPTCHA. Each scenario SHALL assert its outcome, that no secret value appears in any tool response, and the token budgets of the output contract. The run SHALL report the tool calls and tokens read per scenario. `pnpm evals:model` SHALL run whole tasks with a model, against Rastro or any other MCP browser server, judge them by what the site received, and send nothing without a key. Neither SHALL run as part of `pnpm test`.

#### Scenario: A budget regression
- **WHEN** a change makes the login page's view exceed 400 tokens
- **THEN** `pnpm evals` fails on that scenario

#### Scenario: A leaked secret
- **WHEN** any tool response of the login scenario contains the password it filled
- **THEN** `pnpm evals` fails

### Requirement: Diagnosis
`rastro doctor` SHALL check the Node version, the browser and its sandbox, the display, the keyring, the folders and the version of running daemons, and SHALL say how to fix each problem. A Node version that is too old SHALL be said before anything else runs.

#### Scenario: No keyring
- **WHEN** the machine has no keyring and the user runs `rastro doctor`
- **THEN** the keyring line says what to install and the others are still checked
