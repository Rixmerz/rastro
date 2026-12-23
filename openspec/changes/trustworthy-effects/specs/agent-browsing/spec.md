## MODIFIED Requirements

### Requirement: Minimal view
`rastro view` SHALL print the page URL and title followed by the elements that can be acted on, each with a ref, role, accessible name, value and state (pressed, selected, expanded, invalid, disabled), grouped by landmark region and, inside tables and lists, by row. Elements that act as controls without being announced as such SHALL be listed too. A region with more than 25 controls SHALL be shortened, saying how many are hidden and how to see them. Link URLs SHALL be omitted unless `--urls` is given, and passwords SHALL be shown as `•••`. `--all` SHALL write the full accessibility tree to a file and print its path.

#### Scenario: Login page
- **WHEN** a page has a navigation with 2 links and a main form with an email field, a password field and a submit button
- **THEN** the view lists `main:` with three refs and `nav:` with two links, and no link URLs

#### Scenario: Large region collapsed
- **WHEN** the navigation contains 42 links
- **THEN** the view prints the first ones and `+N more` with a hint, and `rastro view nav` lists them all with refs

#### Scenario: Find by text
- **WHEN** the agent runs `rastro view --find "Customer 7"` on a table with one «Edit» button in each row
- **THEN** the button of that customer's row is listed, with the row's text

### Requirement: Actions with effect summary
The actions SHALL be `click`, `dblclick`, `fill`, `clear`, `type`, `press`, `select`, `check`, `uncheck`, `hover`, `scroll`, `upload` and `drag`, and the navigations `open`, `goto`, `back`, `forward` and `reload`. Each SHALL receive a sequential id and SHALL return one line with: the new URL if it navigated, attributed requests, failed and 4xx/5xx answers, messages that appeared or left, cookies and storage changed, new elements, control states, console errors, dialogs, tabs, downloads, writes blocked, held or sent from elsewhere, and the blocked state. A field action SHALL say what the field holds when it is not what was typed. Zero-valued counters SHALL be omitted. `no effects` SHALL be printed only when all of it was read and nothing changed.

#### Scenario: Click that navigates and fails a request
- **WHEN** clicking the submit button posts a login, redirects to `/dashboard` and `/dashboard` requests `/api/cart` which answers 500
- **THEN** the output is one line like `#4 → /dashboard · 9 req (1× 500) · +2 cookies · 18 new elements · console: 1 error`

#### Scenario: Action with no visible effect
- **WHEN** the agent hovers an element that triggers nothing
- **THEN** the output is `#5 · no effects`

#### Scenario: A declined card
- **WHEN** a click makes the text «Error: the card was declined» appear with no request
- **THEN** the line says `says «Error: the card was declined»`

#### Scenario: An action that fails after sending
- **WHEN** a click times out after its handler posted `/order` and nothing answered
- **THEN** the error says that the write was sent, that there is no answer yet, and not to retry before checking

### Requirement: Quiet window
An action SHALL be considered finished when no request it caused is pending and the page has not changed for the quiet period (default 200 ms), or when the maximum window (default 5000 ms) elapses. Changes that the page makes by itself and long-lived connections SHALL NOT keep the window open. What arrives later is late, not lost. Both limits SHALL be configurable for each session.

#### Scenario: Page with polling
- **WHEN** a page polls an endpoint every 300 ms and the agent clicks a button that fetches once
- **THEN** the action returns within the maximum window and the summary counts only the button's request

### Requirement: Autonomous policies
With no human present, the system SHALL apply policies and report each occurrence: `alert` closed; `confirm`, `prompt` and leave-page warnings dismissed unless `rastro dialog accept` was given for that action or the session was opened with `--dialogs accept`; new tabs recorded and not focused; downloads saved with their full path; every wait bounded (5 s for an action on an element); a crashed page reopened at its address, saying so; a page that does not answer named within 10 s. When the page shows a visible CAPTCHA, a two-factor prompt or a bot wall, the action SHALL report `blocked: <reason>` and SHALL NOT retry. If the command that asked goes away, its action SHALL stop.

#### Scenario: Confirm dialog
- **WHEN** a click opens `confirm("Are you sure?")`
- **THEN** it is dismissed, the line says what was asked and how to accept it, and after `rastro dialog accept` the repeated click is accepted

#### Scenario: Popup
- **WHEN** a click opens a new tab
- **THEN** the summary includes `opened tab t2`, the current tab stays active, and `rastro tabs` lists it

#### Scenario: CAPTCHA
- **WHEN** after an action the page contains a reCAPTCHA, hCaptcha or Turnstile challenge
- **THEN** the summary includes `blocked: captcha`

#### Scenario: Timeout
- **WHEN** an action target never becomes actionable
- **THEN** the command fails after the timeout with the reason and the attempt is recorded in the trace

## ADDED Requirements

### Requirement: Several steps in one call
`rastro fill ref=value … [--submit ref]` SHALL fill several fields, and `rastro steps "<command>" …` SHALL run several commands, stopping at the first that fails or shows something nobody asked for. `rastro wait` SHALL wait for one condition: a text, its absence, an address, an element or a download.

#### Scenario: A step that opens a dialog
- **WHEN** the second of four steps opens a confirm
- **THEN** the last two are not run and the output says why

### Requirement: Attaching to an open browser
`open --attach` SHALL connect to a browser of this machine that the person has open, work in a tab of its own, never close it, and say that the guard covers only what happens from then on. The person's tabs SHALL be listed and SHALL NOT be touched unless one is selected.

#### Scenario: Closing the session
- **WHEN** an attached session is closed
- **THEN** the browser and the person's tabs stay open

### Requirement: Session settings
A session SHALL accept language, time zone, location, colour scheme, screen, user agent, headers, proxy and HTTP login at `open`. `rastro.config.yaml` in the working directory MAY set only those that give no permission and carry no credential. An HTTP login SHALL be sent only to the site opened with it.

#### Scenario: Another site asks for a login
- **WHEN** a page embeds a frame from another host that answers 401
- **THEN** that host does not receive the credentials
