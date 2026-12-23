# routine-tools Specification

## Purpose
Lets an agent run a saved site task as a tool with typed parameters instead of browsing: only flows that opt in with a `tool:` block, exposed as their own tool only after a verified run, with scoped permissions, one login refresh before any write, and a result that says whether a retry is safe.

## Requirements

### Requirement: Routine manifest
A flow SHALL become a routine only when it carries a `tool:` block with a
non-empty `description` and an `effect` of `read`, `write` or `destructive`. The
block MAY declare `session`, `allowWrite`, `allowUpload`, `login` and
`loginWhen`. A flow without the block SHALL NOT be exposed as a routine. The
routine's name SHALL be the flow file's basename without its extension, and a
name starting with `rastro_` SHALL be rejected.

#### Scenario: Only flows with a manifest are routines
- **WHEN** the flows directory holds `publish-file.yaml` with a `tool:` block and `recorded.yaml` without one
- **THEN** `rastro routine list` shows `publish-file` and not `recorded`

#### Scenario: Two files with the same `name:`
- **WHEN** two files `a.yaml` and `b.yaml` both declare `name: recorded` and both carry a `tool:` block
- **THEN** they are listed as routines `a` and `b`

### Requirement: Typed routine parameters
A flow parameter SHALL accept a `type` of `string`, `integer`, `number`,
`boolean`, `path` or `url`, an `enum` and an `example`. Running a routine SHALL
validate every supplied value against its type before the first step, and
SHALL fail naming the parameter when a value is invalid or a required parameter
is missing. A `path` SHALL be absolute after expanding a leading `~/`.
Parameters sourced from the keyring SHALL NOT be accepted from the caller.

#### Scenario: A wrong type is refused up front
- **WHEN** a routine with `course: { type: integer }` is run with `course=abc`
- **THEN** it fails with an error naming `course` and no step runs

#### Scenario: A keyring parameter cannot be overridden
- **WHEN** a routine declares `password: { from: secret:school }` and the caller supplies `password`
- **THEN** the run is refused naming `password`

### Requirement: Probation
A routine SHALL be marked verified only after a run of the exact bytes of its
file completed successfully. Any change to the file's bytes SHALL make it
unverified again. Verification SHALL be stored outside the flows directory. A
person's approval (`rastro routine trust <name>`) SHALL cover the exact bytes of the
routine and of its login flow, and SHALL be required with `--routines-only` and with
`routines: trusted` in the policy; the daemon SHALL check the bytes it is about to
run.

#### Scenario: An edit resets verification
- **WHEN** a verified routine's file is edited
- **THEN** `rastro routine list` shows it as unverified until it completes a run again

#### Scenario: A routine changed after its approval
- **WHEN** an approved routine's file is edited and an agent runs it in a server with `--routines-only`
- **THEN** it is refused, naming the command that approves it, and nothing runs

### Requirement: Scoped run with safe retry
`routineRun` SHALL apply the routine's `allowWrite` and `allowUpload` for the
duration of the run and restore the session's previous lists afterwards, also
on failure. When a step fails, the page matches `loginWhen`, a `login` flow is
declared and no write request (any method other than GET, HEAD or OPTIONS) was
sent during the run, it SHALL run the login flow once and rerun the routine
from the start. It SHALL NOT rerun a routine after a write request was sent.

#### Scenario: Expired login is recovered once
- **WHEN** the first step of a routine lands on a login page matching `loginWhen` and the routine declares `login: login-school`
- **THEN** `login-school` runs, the routine reruns from step 1, and the result says the login was refreshed

#### Scenario: No retry after a write
- **WHEN** a routine fails at step 6 after step 4 sent a POST
- **THEN** the routine is not rerun and the result says a write was sent and a retry is not safe

#### Scenario: The session's lists survive the run
- **WHEN** a session opened with `--allow-write a.example` runs a routine whose `allowWrite` is `[b.example]`
- **THEN** during the run writes to `b.example` are allowed, and afterwards the session's list is `[a.example]` again

### Requirement: Structured routine result
A routine run SHALL return whether it succeeded, the number of steps run, the
final page URL, the write requests sent (method, path, status and redirect
target, or that no answer came), and the range of action ids as evidence. On
failure it SHALL also return the failing step, the reason, and whether a retry is
safe. A failure after a write SHALL keep that report, also when the run was
cancelled or its time ran out.

#### Scenario: Failure says whether retrying is safe
- **WHEN** a routine fails at a click before any write request
- **THEN** the result names the step, the reason, and says the retry is safe

#### Scenario: The answer was lost
- **WHEN** the server receives a routine's POST and never answers
- **THEN** the result lists it as possibly processed and says not to retry

### Requirement: Routine tools over MCP
`rastro mcp` SHALL expose `rastro_routines`, listing each routine with its
description, parameters, verification state and any problem, and
`rastro_routine_run`, which runs any routine by name, verified or not. It SHALL
also expose each verified routine as a tool named after the routine, whose input
schema is generated from the routine's typed parameters and whose annotations
follow its `effect`: `read` as read-only only when it declares no writes, `destructive` as destructive, and
neither as idempotent. The server SHALL watch the routine directories and add,
update or remove those tools when files change, and a file that fails to parse
SHALL lose its tool without stopping the server. A `secret:` reference SHALL be
refused in a parameter that the routine does not declare secret.

#### Scenario: A routine goes live after its first good run
- **WHEN** an unverified routine completes a run through `rastro_routine_run`
- **THEN** a tool with the routine's name appears in the server's tool list

#### Scenario: A broken edit does not take the server down
- **WHEN** a routine file is saved with invalid YAML while the server runs
- **THEN** its tool is removed, `rastro_routines` shows the parse error, and the other tools keep working

#### Scenario: A timed-out call is not reported as a failure
- **WHEN** the time limit of a routine passes while it runs
- **THEN** the run stops, no later write leaves, and the answer lists the writes already sent instead of a bare failure

### Requirement: Routine directories
Routines SHALL be read from the directories in `RASTRO_FLOWS` when it is set,
and otherwise from `./.rastro/flows` when it exists followed by
`~/.config/rastro/flows`. When two directories hold the same routine name, the
first SHALL win and the other SHALL be reported as shadowed. Files ending in
`.link.yaml` SHALL NOT be read as flows.

#### Scenario: Project routines shadow user routines
- **WHEN** both the project and the user directory hold `publish-file.yaml`
- **THEN** the project's is used and the user's is listed as shadowed

### Requirement: Steps that produce outputs
A flow SHALL support a `read` step (a region or target, and an optional `find`)
and a `capture` step (a request pattern whose path may include a query, an
optional JSON path with `[*]`, and optional `fields`), each naming its output
with a unique identifier in `as`. A `capture` SHALL use the most recent request
of the run that matches and has a stored JSON body, waiting up to the session
timeout, and SHALL fail the step when none arrives or the path selects nothing.
A routine's result SHALL carry its outputs, masked, in both its text and its
structured data.

#### Scenario: A routine returns the inbox
- **WHEN** a routine opens a mail list and captures `POST /api/mail?action=list* 2xx` with `json: items[*]` and `fields: { from: sender.name, subject: subject }`
- **THEN** its result has an output that is a list of `{ from, subject }` records

#### Scenario: A capture that never arrives fails its step
- **WHEN** no request of the run matches the capture's pattern within the timeout
- **THEN** the routine fails at that step, naming the pattern
