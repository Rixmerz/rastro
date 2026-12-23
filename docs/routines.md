# Flows and routines

A flow is a task saved as a YAML file. A routine is a flow with a `tool:` block, so
an agent can call it by name with typed parameters.

## Make a flow

**From what an agent did.** Every action is in the trace, so save the range that
worked:

```bash
rastro history
rastro flow save publish --from 12 --to 18
```

**By showing it.** This opens a visible browser with its own profile:

```bash
rastro record start https://shop.test/login
rastro record stop --save publish
```

Only events made by the browser are recorded; a page cannot invent a step. If
something you did has no step kind, `stop` says which. Passwords are not saved:
they become parameters.

**From Chrome's Recorder**: `rastro flow import recording.json publish.yaml`.

A bare name is a file in `.rastro/flows/` when the project has that folder, and in
`~/.config/rastro/flows/` otherwise. Overwriting one keeps the previous version as
`.bak`.

## The file

```yaml
name: add-note
params:
  title: { type: string, description: Title of the note }
  password: { secret: true, from: "secret:notes.password" }
steps:
  - open: https://notes.test/login
  - fill: { label: Password }
    value: "{{password}}"
  - click: { role: button, name: Sign in }
    expect:
      url: /notes
      requests: ["POST /login 3xx"]
  - fill: { label: Title }
    value: "{{title}}"
  - click: { role: button, name: Save }
    expect: { requests: ["POST /api/notes 2xx"] }
  - capture: { request: "GET /api/notes 2xx", json: "items[*]", fields: { id: id, title: title } }
    as: notes
```

### Steps

| Step | What it takes |
|---|---|
| `open`, `goto` | an address |
| `back`, `forward`, `reload` | `true` |
| `click`, `dblclick`, `hover`, `check`, `uncheck` | a target. Clicks take `button: right` and `modifiers: [Control]` |
| `fill`, `type`, `select`, `upload` | a target, and `value` or a list of `values` |
| `press` | a key such as `Control+a`, and a `target` if it needs one |
| `drag` | a target, and another one in `to` |
| `scroll` | `up`, `down`, `left`, `right`, `top`, `bottom`, `50%`, or `into view` with a `target`. `until` stops at a text |
| `tab` | `{ url: /report/* }`: go on in the tab with that address |
| `wait` | `text`, `gone`, `url`, `download: true` or `ms` |
| `assert` | `text`, `url` or `request`; stops the run when it is not so |
| `if` | the same conditions, with `then` and `else` |
| `read` | text of a `region` or a `target`, named with `as` |
| `capture` | JSON out of an answer of this run, named with `as` |

A **target** has any of `role`, `name`, `text`, `label`, `placeholder`, `testId`,
`id`, `css`, `row` and `frame`. Prefer `role` and `name`. If two elements fit, the
run stops instead of picking one.

A **request pattern** is `METHOD path status`, such as `POST /api/orders/* 2xx`.
Addresses are compared by path, and `*` stands for anything.

A step that acts also takes `expect`, and `dialog: accept`, `dialog: dismiss` or
`dialog: { accept: "text" }` for the question it opens. An unknown field is an
error, so a typo cannot be ignored.

## Run it

```bash
rastro flow run add-note --param title=Milk
rastro flow run add-note --from 4 --param title=Milk
```

It stops at the first step that fails and says which one and what was already
written. It also stops at a CAPTCHA, a one-time code or a bot wall, and exits with
3. Answer it in a visible browser and go on with `--from`. A flow that deals with
such a page itself says `onBlocked: continue`. After a stop, a time
limit or Ctrl-C, no more writes leave.

Exit codes: 0 done, 1 a step failed, 2 wrong usage, 3 a person is needed.

## Check without writing

```bash
rastro flow check add-note --param title=Milk
```

It goes through the flow with every write cut, and says for each step whether its
element is still there and what it would have sent. It exits with 0 when the flow
still fits the site and 1 when it does not, so it can run every night. What only
exists after a write cannot be checked, and it says from which step.

If the flow logs in by posting a form, that login is a write too. Log in to the
session first, or the check ends there.

## Routines

```yaml
name: add-note
tool:
  description: Adds a note to the notebook
  effect: write                 # read, write or destructive
  session: notes                # which session it runs in
  allowWrite: [notes.test]
  login: notes-login            # a flow to run once if the page asks to log in
  loginWhen: { url: /login }
params:
  title: { type: string, description: Title of the note }
  kind: { enum: [idea, task], default: idea }
steps:
  - open: https://notes.test/new
  - fill: { label: Title }
    value: "{{title}}"
  - select: { label: Kind }
    value: "{{kind}}"
  - click: { role: button, name: Save }
    expect: { requests: ["POST /api/notes 2xx"] }
```

```bash
rastro routine list
rastro routine run add-note --param title=Milk
```

Parameters are checked before the first step. The types are `string`, `integer`,
`number`, `boolean`, `path` (absolute or `~/…`) and `url`, with `enum` and
`default`. Anything undeclared is refused.

The result says whether it worked, the data it captured, every write with its
status, and on failure whether a retry is safe. Over MCP, a routine becomes a tool
with its own name after one good run of those exact bytes. An edit takes that away
until the next good run.

### Approve what an agent may run

An agent that can write files could write a routine. To let it run only the ones
you have read:

```bash
rastro routine trust add-note
rastro routine trust add-note --revoke
```

The approval covers the exact bytes of the routine and of its login flow. It is
required with `rastro mcp --routines-only` and with `routines: trusted` in the
[policy file](safety.md#the-policy-file).

## Take it elsewhere

| To | Run |
|---|---|
| A Playwright test | `rastro flow export add-note --playwright --out add-note.spec.ts` |
| HTTP, without a browser | `rastro flow link add-note` ([recipes](recipes.md)) |
| A TypeScript or Python client | `rastro flow emit add-note --lang py` ([clients](recipes.md#clients)) |
