## MODIFIED Requirements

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
