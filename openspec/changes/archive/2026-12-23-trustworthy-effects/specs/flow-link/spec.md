## MODIFIED Requirements

### Requirement: Compile a run into an HTTP recipe
`rastro flow link <name>` SHALL compile a successful browser run of the flow
into `<name>.link.yaml` next to the flow, either by running the flow with the
given parameters or from an earlier run given as an action range. The recipe SHALL
hold every write of the run, and the reads it needs, in order. It SHALL refuse
what it cannot repeat faithfully, naming it: a parameter that no request carries, a
value found only by its position, steps with `if` or `read`, requests signed by the
page, CAPTCHAs, and writes sent by WebSocket, beacon or worker.

#### Scenario: A form post is linked
- **WHEN** a flow opens a page with a form and submits it, and `rastro flow link` runs it with `--param name=Ada`
- **THEN** the recipe holds the GET of the page and the POST of the form, and the POST body carries `{{name}}` where `Ada` was sent

#### Scenario: A value that cannot be bound
- **WHEN** a parameter's value is in no request of the run
- **THEN** linking is refused, naming the parameter, and no file is written

### Requirement: Recipes carry no credentials
A recipe SHALL NOT contain a cookie value, an `Authorization` value, the value of
any secret parameter or known secret, also when encoded or hashed, or a fixed value
in a field with a credential's name. Linking SHALL abort without writing the file
when it would.

#### Scenario: A secret is bound, never written
- **WHEN** a login flow with a secret password parameter is linked
- **THEN** the recipe sends `{{password}}` and the file does not contain the password

### Requirement: HTTP execution with a safe fallback
A routine SHALL run with engine `browser`, `http` or `auto`. `http` SHALL replay
the recipe with the session's cookies and without a browser. `auto` SHALL use the
recipe only when it is fresh and verified, and SHALL fall back to the browser
**only if no write has left**; a write whose answer was lost counts as sent. A
recipe SHALL be verified only when it matches what the browser sent in two runs
with different values of every parameter. Each good browser run of a linked flow
SHALL be compared without sending anything, and one mismatch SHALL disable the
recipe until it is linked again.

#### Scenario: Linked routine runs without a browser
- **WHEN** a verified, fresh recipe exists and the routine runs with `auto`
- **THEN** the requests are sent over HTTP and no browser is launched

#### Scenario: Expired cookies fall back before any write
- **WHEN** the first GET of an HTTP run is redirected to a login page instead of the recorded 2xx
- **THEN** the routine reruns in the browser

#### Scenario: A lost answer
- **WHEN** the server receives the POST of an HTTP run and cuts the connection
- **THEN** the browser does not run, the server has received it once, and the result says it may have been processed

#### Scenario: A frozen value
- **WHEN** the second browser run sends a total that the recipe keeps from the first
- **THEN** the result names the field and the recipe is not used

### Requirement: Paginated reads
A `capture` with `pages: N` SHALL follow the list it reads for up to N pages, by
cursor, next address of the same origin, page number or offset, and SHALL return
the same items in the browser and over HTTP. It SHALL stop when a page is empty or
repeated. A list that was cut SHALL say so. Without `pages`, no other page SHALL be
read. A write request SHALL NOT paginate.

#### Scenario: A list read returns every page
- **WHEN** a linked routine captures `GET /api/jobs?page=1 2xx` with `pages: 5` and the API has three pages
- **THEN** pages 2 and 3 are read and the captured output holds the items of all three

#### Scenario: Pagination stops on its own
- **WHEN** a page comes back empty, the cursor is null, or the next URL points to another origin
- **THEN** no further page is fetched

### Requirement: Standalone clients from a recipe
`rastro flow emit <name> --lang ts|py` SHALL write a client of one file, with no
dependencies, that sends the same requests as Rastro's own replay. It SHALL refuse
a stale or unreadable recipe and SHALL mark an unverified one in the file and in
its answer. It SHALL take the session from a Cookie header or a Rastro cookie file
supplied by the caller, and keyring parameters from environment variables. No text
of the recipe SHALL be able to run as code.

#### Scenario: A linked routine becomes a Python client
- **WHEN** `rastro flow emit publish-file --lang py` runs on a fresh recipe
- **THEN** `publish_file_client.py` is written next to the recipe, runs with the standard library and returns the same outputs as `--engine http`

#### Scenario: A stale recipe is not emitted
- **WHEN** the flow was edited after it was linked
- **THEN** `flow emit` fails and asks to link again
