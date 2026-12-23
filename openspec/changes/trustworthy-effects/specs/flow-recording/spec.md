## MODIFIED Requirements

### Requirement: Human recording
`rastro record start [url]` SHALL open a visible browser with a persistent profile and record what the person does (clicks, text, selections, checks, keys, uploads, drags, form submissions and navigations) as actions with source `human`, in the same trace and with the same attribution as agent actions. Only events the browser itself produced SHALL be recorded, from a place the page's scripts cannot reach. Password values SHALL be masked at capture time. Dialogs SHALL be left to the person and their answer kept. `rastro record stop [--save <file>]` SHALL include what was done up to that moment, and SHALL name what could not be recorded.

#### Scenario: Record a login
- **WHEN** a human types an email and password and clicks "Sign in" during a recording
- **THEN** `rastro history` shows three human actions, the password masked, and `rastro effects` on the click shows the login post

#### Scenario: Events made by the page
- **WHEN** a script of the page dispatches a synthetic click during a recording
- **THEN** no step is recorded for it

### Requirement: Run, resume and continue
`rastro flow run <file>` SHALL execute steps in the current session, verify expectations after each quiet window and stop at the first failing step with its index and reason and exit code 1. It SHALL also stop at a CAPTCHA, a two-factor prompt or a bot wall, at its time limit, or when its caller goes away, and no write SHALL leave after that. `--from <n>` SHALL start at step n. `--param k=v` SHALL substitute parameters. `rastro record start --continue <file> --at <n>` SHALL run steps before n and then start human recording, and `rastro record stop` SHALL add the new steps to that flow.

#### Scenario: Failing expectation
- **WHEN** step 3 expects `POST /api/login 2xx` and the server answers 401
- **THEN** the run stops with `step 3 failed: expected POST /api/login 2xx, got 401`

#### Scenario: Conditional step
- **WHEN** a step is `if: { text: "Accept cookies" }` with a click in `then`
- **THEN** the click runs only when that text is visible

#### Scenario: A CAPTCHA in the middle
- **WHEN** step 2 lands on a page with a visible CAPTCHA
- **THEN** the run stops there, says `blocked: captcha`, and step 3 sends nothing

### Requirement: Export and import
`rastro flow export <file> --playwright` SHALL generate a `@playwright/test` spec that runs as it is written and does what the flow does, using role, label, text, test id or CSS locators in that order of preference, turning expectations into URL assertions and response waits, and conditions into visibility checks. Secret parameters SHALL be read from environment variables. `rastro flow import <chrome-recorder.json>` SHALL convert a Chrome DevTools Recorder recording into a flow and SHALL name what it could not convert.

#### Scenario: Export a login flow
- **WHEN** a three-step login flow is exported
- **THEN** the generated spec uses `page.getByRole('button', { name: 'Sign in' })`, waits for the login response, and asserts the `/dashboard` URL

#### Scenario: Import Chrome recording
- **WHEN** a Chrome Recorder JSON with a navigate step and a click with selectors `aria/Sign in[role="button"]` and `#submit` is imported
- **THEN** the flow has an `open` step and a `click` step whose target has role `button`, name `Sign in` and CSS `#submit`

## ADDED Requirements

### Requirement: Checking a flow without writing
`rastro flow check <name>` SHALL go through a flow with every write cut, SHALL say for each step whether its element is still there and what it would send, and SHALL exit with 0 when the flow still fits the site and 1 when it does not. What cannot be checked because it comes after a write SHALL be said.

#### Scenario: A button that was renamed
- **WHEN** the site renames the button of step 3 and the user runs `rastro flow check publish`
- **THEN** it names step 3, exits with 1, and the server has received no write
