## MODIFIED Requirements

### Requirement: Attribution
Each event SHALL be classified as `attributed` to exactly one action, `background`, or `unattributed`. The initiator chain that the browser reports SHALL decide before any time window: a request started by the document, a script, a redirect or a navigation that the action caused belongs to it, and one started by a timer that was already running does not. A regular rhythm alone SHALL NOT make a request `background`, and a write SHALL never be `background`. A request that arrives after the action's window closed SHALL be given to the action that caused it, and the next answer SHALL say so. An event that cannot be tied to an action SHALL be stored as unattributed and counted in the action's line.

#### Scenario: Polling is background
- **WHEN** a page polls `/api/poll?t=123` every 300 ms and the agent clicks a button that posts `/api/do`
- **THEN** `/api/do` is attributed to the click and the polling requests inside its window are background

#### Scenario: Repeated clicks are not polling
- **WHEN** the agent clicks «Add one» six times at a steady pace and each click posts `/api/add`
- **THEN** each click is given its own request

#### Scenario: Redirect chain
- **WHEN** a form post answers 302 to `/dashboard`
- **THEN** the post, the redirect and the `/dashboard` document request are attributed to the same action

#### Scenario: Late request
- **WHEN** action 4 schedules an autosave that is sent after its window closed
- **THEN** the next answer starts with `late from #4: POST /draft 200` and `rastro effects 4` lists it

#### Scenario: Nothing is dropped
- **WHEN** an event cannot be classified
- **THEN** it is stored as unattributed and listed by `rastro effects <id> --all`

### Requirement: Append-only trace
The system SHALL record, with monotonic timestamps, agent and human actions, requests, responses, failures, redirects, WebSocket activity, navigations (also those that keep the document), console messages, exceptions, dialogs, downloads, tabs, cookie and storage changes per action, page changes per action, writes sent, held or blocked, and changes of permissions. Bodies SHALL be copied as they arrive, so an answer the page never read is kept. The trace SHALL be limited in size (512 MB for each session by default); past the limit the details of the oldest actions SHALL go first and `history` SHALL stay. `rastro gc` SHALL remove old traces and `rastro purge <session> --yes` everything of a session.

#### Scenario: Trace survives the browser
- **WHEN** the browser crashes and is relaunched
- **THEN** all events recorded before the crash are still returned by `rastro trace`

#### Scenario: Investigating with the browser closed
- **WHEN** the session is closed and the agent runs `rastro effects 4`
- **THEN** the effects of action 4 are printed

## ADDED Requirements

### Requirement: Searching the trace
`rastro trace` SHALL filter by text, address, method and status (`--find`, `--url`, `--method`, `--status`), and SHALL say where a text was found. The search SHALL run on the masked text, so that it cannot confirm a secret.

#### Scenario: Where a price came from
- **WHEN** the agent runs `rastro trace --find 19,90`
- **THEN** the output names the request whose answer carried it and the action it belongs to

### Requirement: Report for a person
`rastro report [path]` SHALL write one HTML page without external resources that says what the session did, what it sent, what was blocked and what could not be seen, with secrets masked and page text escaped.

#### Scenario: Hostile title
- **WHEN** a page is titled `<script>alert(1)</script>` and the report is opened
- **THEN** the title is shown as text and nothing runs
