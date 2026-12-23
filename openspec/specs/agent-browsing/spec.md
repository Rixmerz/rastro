# agent-browsing Specification

## Purpose
Lets an AI agent browse the web autonomously while seeing only what a human perceives: what can be interacted with, and a one-line outcome of each action.

## Requirements

### Requirement: Sessions
The system SHALL keep a named browser session alive across CLI invocations, isolated from other sessions, with its own browser profile and trace. The default session name SHALL be `default`. A session SHALL run headless unless opened for human recording or with an explicit headed flag.

#### Scenario: Open and reuse a session
- **WHEN** the agent runs `rastro open https://example.test` and then `rastro view`
- **THEN** the second command observes the page opened by the first without relaunching the browser

#### Scenario: Two sessions do not share state
- **WHEN** the agent opens `-s a` on one URL and `-s b` on another
- **THEN** `rastro -s a view` shows only the first page and each session has its own trace

#### Scenario: Close a session
- **WHEN** the agent runs `rastro close`
- **THEN** the browser exits, the trace remains on disk, and a later `rastro trace` for that session still returns its events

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

### Requirement: Stable refs
A ref SHALL identify the same element across consecutive views while that element stays attached to the document. Using a ref that no longer resolves SHALL fail with an error telling the agent to run `rastro view` again.

#### Scenario: Stale ref
- **WHEN** the agent acts on ref `e12` after a navigation removed that element
- **THEN** the command fails with `ref e12 not found; run rastro view` and no action is recorded as performed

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

### Requirement: Reading page text
`rastro read` SHALL return the visible text of the page's `main` region, or of
the whole page when there is none; `--region` SHALL select a region by the same
names `view` uses, `--ref` a single element, and `--find` SHALL keep only the
lines containing the text with two lines of context. The text SHALL be masked
with the secret registry and capped (12 000 characters by default) with a note
when cut. The MCP server SHALL expose it as `rastro_read`.

#### Scenario: A mail body that view cannot show
- **WHEN** a page's main region holds a paragraph of plain text and no interactive element
- **THEN** `rastro read` returns that paragraph while `rastro view` does not list it

#### Scenario: A named region
- **WHEN** the agent runs `rastro read --region aside`
- **THEN** only the text of the complementary landmark is returned

### Requirement: Borrowing an installed browser profile
Rastro SHALL list the profiles of installed Chromium-family browsers
(`rastro profiles`, `rastro_profiles`) and SHALL let a session bind to one
(`rastro profile use`, `open --profile`, `profile` on `rastro_open`), the
binding persisting with the session until changed. A borrowed profile SHALL be
launched with the browser that owns it, SHALL keep the system keyring, and
SHALL NOT have its preferences rewritten. A running session SHALL NOT switch
profiles.

#### Scenario: Bind by display name
- **WHEN** the user runs `rastro -s personal profile use brave-origin:Personal`
- **THEN** session `personal` launches Brave Origin on the profile whose name is "Personal"

#### Scenario: A saved write allowlist
- **WHEN** the user runs `rastro -s personal profile use brave-origin --allow-write youtube.com` and then `rastro -s personal open` without `--allow-write`
- **THEN** writes to youtube.com are allowed and writes to any other host are blocked, and `open` says so

#### Scenario: Switching while running
- **WHEN** a session is running and `open` names a different profile
- **THEN** the call fails and asks for the session to be closed first

### Requirement: A borrowed profile must be closed first
Before every launch on a borrowed profile, Rastro SHALL check whether another
process holds it. If one does, the launch SHALL fail without starting a
browser, naming the browser and pid and saying that the user has to close it.
Rastro SHALL NOT close or signal that browser.

#### Scenario: The user's browser is open
- **WHEN** Brave Origin is running on the bound profile and the agent calls `rastro_open`
- **THEN** the call fails at once with a hint to close Brave Origin completely, and the user's browser is untouched

#### Scenario: Another session holds it
- **WHEN** a second session binds the profile a running session uses
- **THEN** its launch fails, saying another Rastro session holds the profile

### Requirement: The user's saved tabs survive
Rastro SHALL copy a borrowed profile's saved-session files aside before
launching and SHALL restore them after the browser closes or fails to launch,
so the user's browser does not restore Rastro's tabs. A copy left by a run that
did not close cleanly SHALL be kept aside, not restored over newer files.

#### Scenario: Clean close
- **WHEN** a session on a borrowed profile opens pages and is closed
- **THEN** the profile's `Sessions/` holds exactly the files it held before the launch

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
