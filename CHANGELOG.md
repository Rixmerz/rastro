# Changelog

Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versioned with [SemVer](https://semver.org/).

## [Unreleased]

## [0.6.0] — 2026-12-23

A review of 0.5.0 left 163 findings. The serious ones shared a shape: Rastro said
something that was not true. `no effects` after a request that came late, `done`
for half a map, `verified` for a recipe with a frozen value. This release fixes the
line you read before you decide, and the guard behind it.

### Breaking

Permissions:

- `open` no longer widens a running session. Use `rastro allow`.
- Local files need `--allow-file <dir>`.
- `localhost:3000` in `--allow-write` means that port only.
- `rastro mcp --routines-only` runs only routines that a person approved with
  `rastro routine trust <name>`.
- Over MCP, writes to every site, local files and an unbound browser profile need a
  flag of `rastro mcp`. The agent cannot ask for them.
- `export pw-trace` always needs `--reveal`. `export` and `screenshot` do not
  replace a file without `--force`.
- A file with a hard link somewhere else cannot be uploaded.

Secrets:

- A stored secret has to be tied to its site before the agent can use it:
  `rastro secret bind <name> --host <site>`, at a terminal. This goes for `fill`,
  `type`, `--param x=secret:<name>` and `--http-auth user:secret:<name>`. A flow's own
  `from:` still works with one that is not tied, and says so.
- A flow that puts a stored secret in an address, a key press or a dialog is refused.
- `close` takes passwords, cookies, tokens and bodies out of the trace. Requests from
  before it cannot be replayed, revealed or linked. `close --keep-raw` keeps them.

Actions and output:

- `confirm`, `prompt` and leave-page dialogs are dismissed instead of accepted.
  Answer the next one with `rastro dialog accept`, or go back to the old way with
  `open --dialogs accept`.
- Missing or extra arguments are usage errors, with exit code 2. `fill e12` with no
  value no longer empties the field: that is `rastro clear e12`.
- `type` goes on after what the field holds, as the documentation said.
- `trace --limit n` gives the last n events. `console` shows what came after the
  last action; `--all` gives the session.
- Page text in `read` and `request --body` goes between `--- page text <mark>` and
  `--- end <mark>`. Programs should use `--json`.
- `--json` answers over the limit are cut and carry `truncated`.
- A flow that stops at a CAPTCHA, a one-time code or a login exits with 3.
- A failed `flow run` exits with 1; it was 0.
- An unknown field or parameter of a flow is an error.
- An old flow that needs a dialog accepted has to say `dialog: accept` in that step.

MCP:

- Tools reject unknown arguments. `rastro_view` with `all` returns the tree, not a
  path.
- A second client no longer shares the first one's browser. `rastro mcp -s <name>`
  sets the session.
- A browser left unused for an hour is closed, and a borrowed profile after 15
  minutes.

Recipes, clients and floods:

- A recipe is verified only by comparing it with what the browser sent in two runs
  with different values. Marks from older versions are ignored: link again and run
  it once more in the browser.
- A list is followed only with `pages: N` in its `capture`.
- TypeScript clients are `<flow>.client.mts`.
- Flows with `if`, and values that cannot be bound, are refused instead of linked.
- A flood stays on the server of its first page (`--hosts` adds others) and does not
  replace an existing map without `--force`.

### Added

- **Effects that can be believed.** Requests are tied to an action by the script
  that started them, not by the clock. The line also gives what the page said, a
  duplicated write, late requests, service workers, WebSocket messages, saved data
  and downloads, and names what could not be seen.
- **A write guard for the whole browser**: popups from their first request, workers,
  WebSockets and frames. Rules can name a method and a path. `--approve-writes`
  holds a write until a person runs `approve` or `deny`, and `--allow-hosts` limits
  reads.
- **A policy file**, `~/.config/rastro/policy.yaml` or `/etc/rastro/policy.yaml`,
  that only takes permissions away.
- **Secrets by name**: `fill e6 secret:<name>` or `--from`, `--stdin` for one that is not
  stored, `secret set --host`, `secret bind`, and `secrets` in the policy file.
- **Actions**: `clear`, `drag`, `wait`, `dialog`, `steps`, `tabs select|close`, mouse
  buttons and modifiers, `--text` instead of a ref, several fields in one `fill`,
  several values in `select` and `upload`, `scroll --until`.
- **Views** with rows, values and states, a region in pages, and controls that have
  no name described by what they look like.
- **Browser settings**: `open --locale --timezone --geolocation --permissions
  --color-scheme --user-agent --header --proxy --http-auth`, and defaults for a
  project in `rastro.config.yaml`.
- **Your own Chrome**: `open --attach` works in a tab of its own and never closes
  yours.
- `doctor`, `report`, `downloads`, `page-tool` (WebMCP), `session export|import`,
  `read --markdown` and `read --llms`.
- **`flow check`** goes through a flow with every write cut and says what no longer
  fits.
- **Flow steps**: `dblclick`, `drag`, `scroll`, `tab`, `wait`, `assert`, `dialog`,
  buttons, modifiers and several values. The Playwright export covers all of them.
- **`flood` presses what it is not sure about with the network cut**, so it maps the
  call without making it. It knows dangerous names in 13 languages. `flood rm`,
  `resume` after a crash.
- **`rastro viewport`** and `open --viewport` / `--mobile`: phone and tablet sizes on
  the live session.
- **`rastro mcp --http`**: the same tools over Streamable HTTP, with a bearer token.
- **`pnpm evals`** drives a real MCP client against the fixture site, and
  `pnpm evals:model` does it with a real model and any other MCP server.
- Recipes write dates, prices, JSON inside strings and files, follow pages, and make
  idempotency keys anew.

### Fixed

- Secrets reached the output through JSON inside strings, URLs, WebSocket messages,
  XML, file names, snapshots and generated code. All of it passes through one mask
  before it leaves the daemon.
- A cancelled or timed-out call kept working, and could write. Now it stops.
- A failed action printed only its error. It also says what it had already sent.
- `no effects` was printed for a request made after the quiet window.
- A replay with no answer after a write was reported as safe to repeat.
- Waiting took 500 ms after every action. It takes 200.
- A crash of one tab no longer closes the browser, and the next answer says what was
  lost.
- Traces grew without limit. `gc` and the size limits keep them bounded.
- `open` and `goto` take local files and bare hosts.
- The package ran with Node versions it could not run on. It needs 22.13.
- The fixture server failed on machines without IPv6.
- The package has a licence, the plugin asks for permission before what widens
  access, and every push runs the tests on two versions of Node.

### Known limits

- WebRTC data channels are not counted or matched against the rules.
- A worker made from a `blob:` may send a WebSocket message in its first
  milliseconds.
- A person has to deal with every CAPTCHA and one-time code.
- Tested on Linux only. The macOS parts exist and have not been run.

## [0.5.0] — 2026-10-13

### Added — `flood`: map a whole site by script

- **`rastro flood <url>`** explores a site with no model in the loop. In every
  reachable screen it activates each interactive element once and records
  what it caused. Parallel workers (`--workers N`) drain one queue
  shallowest-first, so the site is mapped level by level. Workers start with
  the cookies and storage of the calling session.
- **The map.** `map.json` and a token-budgeted `map.md` hold the states, where
  each element led, and an endpoint index by method and path template. Each
  endpoint lists its statuses, body field names and the elements that call
  it. `flood show <name> [S#|E#]` expands one state or endpoint, with the
  worker session and request id for `effects` / `request --curl`.
  `flood resume --from S# --depth +n` floods one branch deeper.
  `--detach`, `flood status|stop|list`, and the MCP tools
  `rastro_flood_start|status|map|resume|stop` cover running it in the
  background.
- **States, not URLs.** Screens are a URL template plus their controls.
  Slugs are learned from sibling links (`/tag/{slug}/`), and numbers inside
  names (`page-{n}.html`) and `index.html` are folded. A link template, a
  repeated list control and a header/nav control are each tried once.
  Against quotes.toscrape.com and books.toscrape.com this takes a flood from
  117 states and a spent budget to 6 states in under 20 seconds.
- **Polite, never stealthy.** Per-host rate with jitter and a concurrency
  cap, backoff on 429/503 with `Retry-After`, robots.txt (unless
  `--ignore-robots`). A CAPTCHA or bot wall pauses the host, and two in a row
  stop it. Writes stay blocked, logout/delete/pay-like elements are never
  clicked (`--skip`, `--include`), and password fields are never filled.

### Changed

- A blocked write now keeps its body, masked, and `effects` shows it, so a
  click that tried to post says what it would have sent.

## [0.4.0] — 2026-10-11

### Added — standalone clients, and list reads that follow their pages

- **`rastro flow emit <name> --lang ts|py`** writes a standalone client from a
  fresh recipe: TypeScript that Node >= 22.18 runs as is, or Python with the
  standard library only. The recipe goes in as data and a small runtime
  replays it under the HTTP runner's rules, so the client does exactly what
  the verified recipe does. No credential in the file: the session comes from
  a Cookie header or the Rastro `cookies.json`, keyring parameters from
  environment variables. Stale recipes are refused, unverified ones warned.
- **Pagination.** `flow link` marks a read routine's product request with a
  `paginate` block when its JSON is one page of a list (a cursor, a next URL,
  a page number or an offset), and the HTTP runner and emitted clients follow
  the pages, up to `maxPages`, merging their items before captures read them.

### Changed — `--json` is a versioned envelope (breaking)

- Every `--json` answer is one line, `{"schemaVersion":1,"ok":true,"data":…}`;
  errors are `{"schemaVersion":1,"ok":false,"error":{"kind","message","hint"}}`
  on stdout as well as text on stderr. Read `.data` where you read the top
  level before. Exit codes are in `rastro --help`: 0, 1 runtime, 2 usage.

### Added — borrowing a browser profile the user already has

A session always ran on a profile of its own, so using the logins of the
browser the user works in meant logging in again inside Rastro.

- **`rastro profiles`** and **`rastro_profiles`** list the profiles of the
  installed Chromium-family browsers (Chromium, Chrome, Brave, Brave Origin,
  Edge, Vivaldi), which one a session uses, and whether each is free or held
  by an open browser.
- **`rastro profile use <browser[:profile]>`** and **`open --profile`**
  (`profile` on `rastro_open`) bind a session to one; `rastro` goes back to
  the session's own profile. The binding sticks to the session.
- A profile held by an open browser is refused before launching, with a hint
  that the user has to close it; the agent-facing docs say never to close it
  for them. Without the check, Chromium handed the launch to the running
  browser and Playwright waited out its timeout.
- A borrowed profile launches with its own browser, keeps the system keyring
  so its logins decrypt, and is not reseeded. Its saved tabs are copied aside
  before launch and restored after close, so the user's browser does not
  reopen Rastro's tabs as the last session.
- A session cannot switch profiles while running, and two sessions cannot hold
  the same profile.
- **`profile use … --allow-write h1,h2`** saves the hosts the session may write
  to with the binding, used by every `open` that names none. `open`, `profile`
  and `profiles` say what the session may write.

## [0.3.0] — 2026-09-27

### Added — reading a page, and routines that return what they read

An agent asked to read a mail in Outlook could not, whatever the model: `view`
lists what can be acted on, a mail body is plain text, and over MCP there was
no `eval` either. Routines had the same gap, reporting what they wrote and
nothing they read.

- **`rastro read`** and **`rastro_read`**: the visible text of `main` (or the
  page), of a region by the view's names, of one ref, or the lines around a
  word; normalised, capped at 12 000 characters with a note, and masked.
- **`read` and `capture` flow steps**, each naming an output with `as`.
  `capture` takes the JSON a request of the run answered with, waiting for its
  body: a JSON path with `[*]`, a `fields` projection, and request patterns
  whose path can now include a query. A JSON document nested in a string is
  parsed on the way.
- Routine and flow results carry the outputs, in text and in data.
- **Captures over HTTP**: `flow link` keeps the captured request and the
  recipe replays the capture; a flow that reads page text is refused.
- The MCP server's instructions point at `rastro_read` for the text a page says.

### Fixed

- A read routine that failed while page scripts POSTed on their own (a capture
  waiting out its timeout on Moodle or Outlook) reported "do NOT retry". With
  `effect: read` and only script POSTs sent, a retry is safe and says so.
- Handing a write's body from the router to the recorder scanned the last 30 s
  of the trace on every allowed write. It is a lookup now.

Verified on the real case that motivated this: `rastro read --region aside`
returned an Outlook inbox as text, and `rastro read` on an open mail returned
its whole body.

## [0.2.1] — 2026-09-27

### Fixed — an agent called a working page "blocked"

An agent asked to read a mailbox opened Outlook, found no mail in `view`, and
reported the page as blocked. The page was fine: the minimal view collapses a
long region into `+N more (… rastro view --region <r> or --find <text>)`, and
the message list was in there. It then clicked a skip link outside the
viewport and waited out a 30-second timeout.

- The skill says a collapsed region is not a missing one, and to expand it or
  `--find` the expected text before concluding anything.
- The `navegador` agent is told that only Rastro declares a page blocked, on
  its own `blocked:` line, and that 404s on images and failed telemetry are
  noise.

## [0.2.0] — 2026-09-26

### Added — routines: saved flows as agent tools

- **A flow with a `tool:` block is a routine**: a description, an `effect`
  (`read`, `write`, `destructive`), and optionally a session, write and upload
  allowlists, and a login flow with the condition that detects a login page.
  Only flows that carry the block are exposed; raw recordings are not.
- **Typed parameters**: `type` (`string`, `integer`, `number`, `boolean`,
  `path`, `url`), `enum` and `example`, validated before the first step, in the
  daemon and in the MCP server. Keyring parameters cannot be supplied by the
  caller.
- **Probation**: a routine becomes its own MCP tool only after the exact bytes
  of its file completed a run (`flow run` or `routine run`). Verification is a
  content-hash marker under `~/.local/share/rastro/routines/`, so an edit resets
  it and a rename keeps it.
- **`routineRun` RPC** runs a routine with its own allowlists for the run only,
  restoring the session's afterwards, refreshes an expired login once **only if
  no write was sent**, and returns a structured result: final URL, writes sent
  with their redirect targets, evidence ids, and whether a retry is safe.
- **MCP**: `rastro_routines` and `rastro_routine_run` always; one tool per
  verified routine with a generated schema and annotations from `effect`,
  reconciled live when files change. A client timeout answers that the routine
  may still be running. `rastro mcp --routines-only` and `--routines=catalog|off`.
- **CLI**: `rastro routine list|show|run`.
- Routines are read from the project's `.rastro/flows/` **and** the user's
  `~/.config/rastro/flows/`, with collisions reported, or from `RASTRO_FLOWS`.

### Added — flow link: replaying a routine over HTTP, without a browser

- **`rastro flow link <name>`** runs a flow once in the browser (or takes an
  earlier run with `--from`/`--to`) and compiles the requests it caused into
  `<name>.link.yaml`: parameters bound back to `{{param}}`, run-specific values
  traced to the earlier response that handed them out and turned into
  extraction rules (JSON path, form input, Location, query, regex), and
  double-submit tokens read from the cookie jar at run time.
- **The recipe holds no credential**: the link aborts before writing if a
  secret, cookie or Authorization value would end up in the file.
- **Engines**: `routine run --engine auto|browser|http` and the same on
  `rastro_routine_run`. `auto` replays over HTTP only with a fresh, verified
  recipe and falls back to the browser only while no write has been sent. A
  recipe is verified by one successful HTTP run, and goes stale when its flow
  changes.
- The HTTP runner uses a cookie jar exported from the browser session
  (`sessions/<name>/cookies.json`, mode 0600), written only for flows that have
  a recipe and holding only the cookies of that recipe's hosts, and applies the
  same upload sandbox and write allowlist as the browser.
- A routine's writes are counted by time, not by attribution: a POST that lands
  after the quiet window still makes a retry unsafe. Background traffic and
  writes the guard blocked do not count.

### Fixed — what the first run against a real Moodle showed

- **The request that mattered was unattributed.** Moodle's file upload landed
  with no action attributed to it, inside the very click that sent it, so a
  recipe built by attribution replayed the form with no file. `flow link` now
  collects requests by time window over the run's actions, leaving out only
  traffic already classified as background.
- **Upload bodies were missing.** Moodle's file picker posts a multipart form
  into an iframe; CDP reports no body for it and `Network.getRequestPostData`
  cannot find it. The write guard's router sees it, so it now hands the body to
  the recorder. Bodies CDP leaves out of an XHR are fetched with
  `getRequestPostData`. The file's bytes are empty in both, which is all a
  recipe needs: the file comes from its parameter at run time.
- **Recipes were full of page chatter.** Moodle sends about 30 script POSTs a
  page. When the flow names what matters in `expect.requests`, a script POST
  is kept only if it is named, sends a file, or something kept reads from it
  (walked as a dependency graph); the rest is listed as dropped. With no
  `expect.requests`, every write stays, since dropping the one that matters
  would make a replay report success having done nothing.
- **Constants were traced as if dynamic.** Words and identifiers that also
  appear in some earlier script (`XMLHttpRequest`, template names, button
  labels) became extraction rules. Only values with a digit, long mixed-case
  tokens, and values found in an `<input>` named like the field are traced now.
- **Results listed every script POST and printed the session key.** Written
  paths no longer carry their query; script POSTs are counted, not listed; an
  HTTP run reports where the last form or navigation landed.

Measured on a real course: publishing a file took 27 s in the browser and
7.7 s over HTTP; creating an assignment, 25 s and 5 s.

### Changed

- The upload sandbox rule moved to `src/security/sandbox.ts`, shared by the
  browser engine and the HTTP runner.
- Continuing a recording (`record start --continue`) keeps the flow's `tool:`
  block and parameters.

### Added — published to npm, and it runs off a Mac

`npm i -g @rixmerz/rastro` is the install now. The plugin's MCP entry runs
`rastro mcp`, so the CLI has to be on `PATH` before `claude plugin install`;
both READMEs say so, because discovering it as `rastro: command not found` is
what happened.

The package is scoped because npm refuses the bare name: its typosquat filter
rejects `rastro` as too close to `astro`, and a 404 on the registry means only
that nobody holds the name, never that publishing it will be allowed. The
binary is still `rastro`, so nothing downstream — the plugin's `.mcp.json`
included — changes.

Two things stood between the working tree and a package that runs once
installed, and neither shows up in a repo checkout:

- **`bin/rastro.js` imported `src/cli/main.ts`.** Node refuses to strip types
  under `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`) — by
  design, so nobody ships raw TypeScript. The published package therefore
  carries `dist/` and no `src/`, and `bin` picks whichever is present: source in
  a clone so edits need no build, compiled once installed. `src/cli/main.ts`
  reached for `../mcp/server.ts` with the extension hardcoded, the one path that
  would have failed *only* for `rastro mcp`, which is to say only under the
  plugin.

- **Every browser candidate was an absolute `/usr/bin` path.** On macOS none
  matched, `executablePath` came back undefined, and playwright-core failed with
  `run npx playwright install` — wrong advice here, since Rastro drives your own
  browser and profile and never downloads one. The macOS `/Applications` paths
  are in the list, and an exhausted lookup now throws naming `$RASTRO_CHROMIUM`
  instead of returning undefined.

### Fixed — Playwright's launch defaults, inherited without reading them

Three switches came from `launchPersistentContext`'s defaults rather than from
any decision here. None of them failed a test, because each one is only visible
to a human looking at the browser.

- **Extensions work.** Playwright passes `--disable-extensions` and
  `--disable-component-extensions-with-background-pages` on every launch, so a
  profile's own password manager or ad blocker sat there inert and
  `--load-extension` was ignored. Both are dropped now, headless included: a
  flow recorded with an extension shaping the page has to replay against that
  same page. `RASTRO_EXTENSIONS` (`:`-separated directories) loads unpacked
  extensions at launch, for the headless case nobody can click through a store.
  The cost is stated in the README and on the guard itself: an extension's
  background service worker is not a page, so its requests bypass the write
  guard entirely — unblocked and untraced.
- **Headed sessions have scrollbars again.** A fixed `viewport` is applied via
  `Emulation.setDeviceMetricsOverride`, which suppresses them, so a human
  driving a recording could not scroll or see how much page was left. Headed
  now runs on the real window (`viewport: null`); headless keeps 1280×900,
  where screenshots need a predictable size and nothing renders a scrollbar.
- **The sandbox is on.** `chromiumSandbox` defaults to off, which adds
  `--no-sandbox` — a renderer escape away from a profile that holds live
  logins.

`RASTRO_CHROMIUM` now also falls back to Chrome, Brave or Edge when Chromium is
absent, instead of dropping to Playwright's bundled browser. It stays the way to
reach a real Google Chrome, which is the only build the Web Store will install
into and the only one reporting a `Google Chrome` brand to sites that gate on
it. Chromium stays first: switching engines under a live profile is what
corrupts it.

### Fixed — the docs said nothing, so sessions got thrown away

- **`open` on a live session applies `--allow-write`, `--allow-upload` and
  `--dialogs` in place, and with no url it does not navigate.** The engine has
  done this since R10, but no document mentioned it, so a session that turned
  out to need one more host got closed and reopened — losing whatever the page
  was holding, which on a Moodle course is edit mode and on a mail client is a
  draft. README, `README.es.md` and the skill's `autonomy.md` now say so, with
  the trap that comes with it: each list is **replaced, not merged**.
- A test covers the upload half. R10 only ever proved `--allow-write`, and
  upload is the one worth proving, since the alternative to widening it live is
  throwing the session away.
- `upload` was missing from the flow step-kind table in `flows.md`, having been
  added to the engine without reaching the docs.
- `flows.md` gains the gotchas that cost silent failures in real use: `css`
  takes Playwright's full syntax (`>>`, `nth=`); a hidden `input[type=file]`
  still uploads, and un-hiding one leaves it swallowing clicks; an editor that
  exposes a contenteditable as `role=button` makes `fill` refuse it; a fixed
  navbar intercepts clicks; and `check`/`uncheck` are idempotent, so an
  `expect.requests` on them fails runs that actually succeeded.

### Added — a recorded upload is replayable

- **`upload` is a flow step.** It was not one at all, so recording a teacher
  attaching a PDF fell through to the text-input branch and saved a `fill`
  whose value was `C:\fakepath\Instrucciones.pdf` — the placeholder every
  browser shows a page instead of the real path, on purpose. The flow silently
  attached nothing.
- Capturing a file input now records an `upload` step whose value is a
  **parameter**, with the recorded file name kept as the parameter's
  `description`. The path comes from the caller at run time, the way the course
  URL already could. The upload sandbox applies to the resolved path, symlinks
  and all.
- Flow parameters accept a `description`.

The **locator** is deliberately not parameterised: which section of a course a
file belongs in is a judgment call that changes per upload, so the agent looks
at the page and decides, then runs the flow for the mechanical part. A flow
that quietly attaches a file to the wrong unit is worse than one that stops.

### Added

- **Secret vault** in the system keyring (libsecret): `rastro secret
  set|list|rm`. `set` asks for the value on the terminal with echo off and
  refuses it as an argument; when the process has no terminal, it opens one.
  **There is no `get`** except behind `--reveal`, documented as human-only.
- Flow parameters accept `from: secret:<name>` (or `--param k=secret:<name>`).
  The **daemon** resolves the reference at run time, registers the value for
  masking, and aborts before the first step when the entry is missing. The value
  never passes through `argv`.
- `rastro flow save|run` accept a **bare name**, resolved against
  `./.rastro/flows/` and, failing that, `~/.config/rastro/flows/`. A path is
  still treated as a path.

### Fixed — zombie daemons

- **`rastro status` was killing healthy daemons.** A daemon handles one request
  at a time, so during a navigation, a flow or a slow XHR, `status` sat waiting;
  at the 2 s timeout it was declared dead and **its socket was deleted**. The
  next command could not find it, spawned a second daemon on the same browser
  profile, and the first was orphaned with its Chromium still open — exactly the
  zombie that function was meant to report on. A timeout is now reported as
  `busy`; only a refused or absent socket is cleaned up.

### Added — daemon control

- The daemon writes `daemon.pid` (0600) and appears as `rastro[<session>]` in `ps`.
- `rastro kill [--force]` stops it by signal. `close` travels through the same
  serialised queue as everything else, so it cannot reach a wedged daemon, which
  is exactly when it is needed. When the process is already gone, it cleans up
  the files it left behind.
- `rastro status` distinguishes `running`, `busy` and `stopped` instead of lying.

### Fixed — found by a full sweep of every command

- `select` with a value that is not one of the options waited out the full
  30-second timeout and then reported only that it had timed out. It now checks
  the options first and fails in ~0.2 s naming them:
  `no option «cl» · available: CL, AR`.
- `replay <id>` without `--yes` printed its refusal and **exited 0**, so a script
  could not tell the refusal from a completed replay. It is an error now.
- `rastro tabs use t2` listed the tabs, ignored the argument and changed
  nothing, without a word. A stray positional is rejected.

### Fixed

All three came out of using Rastro against a real site, not out of the suite.

- `eval` cut its result at 1024 bytes inside the engine, with no marker and no
  spill file: any large extraction lost its tail in silence. It no longer
  truncates, and the CLI spills anything over 4 KB to a 0600 file, as it already
  did for every other output.
- `request --body --json` returned headers and timings but never the body.
- A download left Playwright's own artifact on disk at **0644** — a second,
  world-readable copy of the file, next to the 0600 one.

### Added — the omnibox no longer goes to Google

- A new profile is pointed at **DuckDuckGo**. Chromium's built-in default is
  Google, and Google refuses automated browsers: anything typed in the address
  bar that is not already a URL becomes a Google search and lands on a
  reCAPTCHA that **will not validate no matter who clicks it**, a human driving
  a recording included. It is written before launch, since Chromium rewrites
  Preferences on exit, and a search engine the user picked later is left alone.

### Fixed — human recording never opened a window

- `record start` on a session that was **already open** kept the browser
  headless while reporting `recording started`. The human it exists for saw
  nothing. Two causes, both needed: `recordStart` only asked for a headed
  browser when there was no session at all, and `Session.relaunch()` rebuilt
  the context from the value it was constructed with, so even when the engine
  did flip `headed` the new value never arrived. `relaunch(headed)` now takes
  it, and recording switches an open session over.

### Tested, where it had been assumed

Closing the gaps a full sweep exposed. No production code changed here — these
paths worked; nothing had proven it.

- **The upload sandbox now runs end to end through `act`**, against a fixture
  page that finally has a file input. It used to call the private guard
  directly, which left `setInputFiles` itself unproven. The **symlink escape**
  is covered too: a link inside an allowed directory pointing at `/etc/hostname`
  is refused — verified to slip through when the `realpath` resolution is
  removed.
- **`replay --yes` actually replays.** Only the refusal had been tested, so the
  side-effecting path of a side-effecting command had never run. Its write guard
  is covered as well: a replay to a host that was never allowed is blocked.

### Known, unfixed

- The `human capture: overlapping fast gestures (R4)` test is **intermittent**:
  it fails in roughly one run in three, and always when run in isolation with
  `-t`. It fails the same way on the commit before this change, so it predates
  it. It depends on the POST being attributed to the click inside the quiet
  window.

- Against the loopback test server, requests started by `fetch()` never emit
  `Network.loadingFinished`, so their body is not stored and no test can cover
  that path. **It does work against real sites** (verified with two different
  XHR POSTs, one of 165 KB), so this is a limitation of the fixture, not of the
  recorder. Body tests lean on the navigation response for now.

## [0.1.0] — 2026-09-13

First release. Rastro arrives complete: minimal perception, causal trace,
investigation on demand, safety for unattended operation, and human flow
recording.

### Added

**Minimal perception (the core)**
- `rastro view` shows only the interactive surface a human perceives: elements
  with a `ref` (`e12`), grouped by region, with large regions collapsed to a
  preview plus a count. Measured on real sites: Hacker News 62 tokens, `/login`
  55, Wikipedia 268.
- Every action (`click`, `fill`, `press`, `select`, `goto`…) returns **one line
  of effect**: `#3 → /dashboard · 1 req (1× 200) · +1 cookie`. The agent does not
  get the whole page again.
- Built on `playwright-core` 1.63's `page.ariaSnapshot({mode:'ai'})`; refs
  resolve through the `aria-ref=eN` selector and are stable across snapshots of
  the same element.

**Causal event trace**
- A raw CDP session per page (Playwright drops the `initiator`) recording
  requests, responses, navigations, cookies, console, dialogs and downloads into
  append-only SQLite (`node:sqlite`, WAL, one DB per session, mode 0600).
- **Action → effect attribution**, the differentiator: a quiet window (500 ms,
  5 s cap) + CDP's `initiator` + background-noise detection (analytics hosts,
  `setInterval` stacks — which need `Runtime.setAsyncCallStackDepth` — recurring
  URLs by coefficient of variation < 0.35, ping/beacon). Three buckets:
  `attributed` / `background` / `unattributed`. **Nothing is discarded.**
- Investigation in levels: `effects <n>` → `request <id> --curl` →
  `snapshot <n> --before` → `trace --action <n>`.
- Response bodies in a sha256-named `BodyStore`, outside the trace.

**Safety for running with nobody watching**
- **Write guard:** POST/PUT/PATCH/DELETE to hosts outside `--allow-write` are
  aborted before leaving the browser; covers 307/308 redirects via CDP Fetch.
- **Secret masking** in *every* output: `--json`, HAR, `pw-trace` and ARIA
  snapshots. It recognises field names in English, Spanish and Portuguese
  (`clave`, `contrasena`, `senha`, `codigo`), with diacritics stripped, and the
  form-urlencoded form of the value. `--reveal` unmasks one command at a time.
- **Page content delimited in «»** — data, never instructions.
- Block detection (CAPTCHA, 2FA, bot-block) reporting `blocked:` and stopping
  automatic execution.
- Upload sandbox (`--allow-upload`), downloads at 0600, explicit dialog and
  popup policies.

**Flows (phase 2)**
- `rastro record start/stop` records a human session in a visible browser and
  saves it as causal YAML (per tab, rejecting cross-frame steps).
- A runner with parameters, conditions and expectations.
- Export to a Playwright test; import from Chrome DevTools Recorder.

**Integration**
- CLI first; one daemon per session over a Unix socket (newline-delimited JSON,
  auto-spawn, idle exit).
- MCP server with 10 tools and `resource_link` for files.
- Claude Code plugin: the `rastro` skill (≤ 1500 tokens), the `navegador`
  subagent, `.mcp.json`.
- Exports: HAR 1.2, Chrome Trace Event Format (Perfetto/DevTools), Playwright
  `trace.zip`.

### Platform notes

- **The discrete GPU stays asleep.** `--disable-gpu` alone does not stop
  Chromium's GPU process from opening `/dev/nvidiactl`. Rastro points the
  browser's environment at the non-NVIDIA vendors
  (`__EGL_VENDOR_LIBRARY_FILENAMES`, `VK_ICD_FILENAMES`,
  `__GLX_VENDOR_LIBRARY_NAME=mesa`, `CUDA_VISIBLE_DEVICES=""`). Verified: zero
  NVIDIA file descriptors with Wikipedia open. Opt out with
  `RASTRO_KEEP_GPU_ENV=1`; values the user sets win.
- TypeScript run directly by Node ≥ 22.5 (type stripping, `erasableSyntaxOnly`:
  no enums, no parameter properties, no namespaces; relative imports end in
  `.ts`).

### Quality

- 336 tests across 19 files (unit, integration, and end-to-end CLI → daemon →
  real engine), with `tsc` and `eslint` clean.
- One adversarial review (20 findings) and one security audit (13 findings, 5
  high) fixed in full, each with a regression test. The 5 high ones were secret
  leaks through `--json`, snapshots, HAR and `pw-trace`.

[Unreleased]: https://github.com/Rixmerz/rastro/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/Rixmerz/rastro/releases/tag/v0.6.0
[0.5.0]: https://github.com/Rixmerz/rastro/releases/tag/v0.5.0
[0.4.0]: https://github.com/Rixmerz/rastro/releases/tag/v0.4.0
[0.3.0]: https://github.com/Rixmerz/rastro/releases/tag/v0.3.0
[0.2.1]: https://github.com/Rixmerz/rastro/releases/tag/v0.2.1
[0.2.0]: https://github.com/Rixmerz/rastro/releases/tag/v0.2.0
[0.1.0]: https://github.com/Rixmerz/rastro/releases/tag/v0.1.0
