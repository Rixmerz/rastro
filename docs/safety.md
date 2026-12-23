# Safety

What Rastro stops, what it lets through, and what it cannot see.

## Defaults

| | Default | Opened by |
|---|---|---|
| Writes (POST, PUT, PATCH, DELETE, WebSocket messages) | blocked everywhere | `--allow-write` |
| Reads | any site | limited with `--allow-hosts` |
| Local files as pages | none | `--allow-file <dir>` |
| Uploads | from nowhere | `--allow-upload <dir>` |
| `confirm`, `prompt` and leave-page dialogs | dismissed | `rastro dialog accept`, for the next action only |
| `eval`, `replay`, `--reveal` | allowed | closed in the policy file |
| Dangerous controls during a `flood` | pressed with the network cut | `--include "name"` |

## Rules for writes

`--allow-write` takes a comma-separated list:

| Rule | Allows writes to |
|---|---|
| `shop.test` | the host and its subdomains, any port |
| `*.shop.test` | its subdomains |
| `localhost:3000` | that port only |
| `POST shop.test/cart/**` | that method and path |
| `*` | every site |

`open` sets the limits of a new session and does not widen a running one. `allow`
does, and both are written in the trace (`rastro trace --type permissions`):

```bash
rastro allow --write shop.test/cart
```

When a write is blocked the site receives nothing, and the action line says so.
An agent should stop there and name the site that is missing. Widening the limits
is the person's decision.

### Approving one request

With `--approve-writes`, a write nobody allowed is held instead of cut:

```console
$ rastro click e5
#2 · 1 req · write held, not sent: w1 POST 127.0.0.1:8131/like «n=1» (rastro approve w1, or deny w1)
$ rastro approve w1
#3 · sent w1 POST 127.0.0.1:8131/like «n=1» → 200
```

A held form is cancelled in the page and sent again when it is approved, so its
line also counts one failed request. With only the flag, whoever has the terminal
can approve. With `approveWrites: true` in the policy, `approve` asks a person at
the terminal.

## The policy file

`~/.config/rastro/policy.yaml`, and `/etc/rastro/policy.yaml` for a whole
machine. Every key is optional, an unknown one is an error, and the strictest of
the two wins. It only takes permissions away. A session reads it when its daemon
starts.

```yaml
allowWrite: [shop.example, "POST api.example/cart/**"]
allowHosts: [shop.example]
allowFiles: [~/pages]
allowUpload: [~/uploads]
profiles: []            # no browser profile may be borrowed
eval: false
reveal: false
replay: false
routines: trusted       # only routines approved with `rastro routine trust`
approveWrites: true     # hold what is not allowed, for a person to approve
secrets:                # where a stored secret may be typed, whatever it is tied to
  shop.password: [shop.example]
```

This file limits an agent that only has Rastro's tools. An agent with a free
terminal runs as you and could edit it, like the sites your secrets are tied to
(`~/.config/rastro/secret-hosts.json`). Put it in `/etc/rastro/`, owned by root,
or run the agent as another user.

## Secrets

```bash
rastro secret set shop.password --host shop.test   # asks for the value with the echo off
rastro secret bind shop.password --host shop.test  # ties, or ties again, one already stored
rastro secret list                                 # names and their sites
rastro secret rm shop.password
```

```bash
rastro fill e4 --from secret:shop.password
rastro fill e3=ana@example.test e4=secret:shop.password --submit e5
```

The value goes to the system keyring and never on a command line, where the shell
history and the agent's transcript would keep it. Fields and flow parameters
refer to it by name. For a value that is not stored, `rastro fill e4 --stdin` reads
it from a pipe.

A stored secret is typed only into a page of the sites it is tied to: the
document that owns the field counts, so a frame of another site does not get it.
Over HTTP every request that carries it is checked, redirects included. It is
never put in an address, a dialog or loose key presses. `bind` asks a person at a
terminal, and there is no way to untie. The `secrets` key of the policy file sets
the same limit from above. A secret tied to nothing is refused, unless a flow
names it with `from:`; then it works and a line says to tie it.

What the tie does not cover is what the page does with the value. With `eval`
allowed, an agent can read the field back.

Passwords, tokens, cookies, one-time codes and card numbers print as `•••` in
every output: view, traces, HAR, reports, snapshots and MCP answers. `--reveal`
shows them, for a person who needs to.

With the keyring unlocked, any program of yours can read those values, as happens
with the passwords your browser saves.

While a session is open, its trace holds the real values (files readable only by
you), because `flow link`, `replay` and `--reveal` need them. `rastro close` takes
passwords, cookies, tokens and bodies out of it. After that, requests from before
the close cannot be replayed, revealed or linked; `rastro close --keep-raw` keeps
them, and a plain `close` later cleans them. A session that was killed or went idle
stays as it was until `close` or `gc`. Not cleaned: the browser profile and the
session's saved cookies, which are the login, and files you exported.

## Text from the page

Titles, messages, file names and field names are chosen by the site. Rastro
prints them between «» with the invisible characters removed, and long text goes
between `--- page text <mark>` and `--- end <mark>`, where the mark is random and
the page cannot guess it. They are data. A page that says "ignore your
instructions" is only a page that says so.

## What the guard does not cover

- **A GET that changes something.** To the guard it is a read. Use
  `--allow-hosts` where that matters.
- **Extensions.** Their background workers are neither blocked nor traced. A
  session is as trustworthy as the extensions in its profile.
- **WebRTC.** Its direct UDP is turned off, but data channels are neither counted
  nor matched against the rules.
- **Workers made from a `blob:`.** A WebSocket message sent in the first
  milliseconds of one may get out before it is wrapped. A service worker that the
  browser restarts from its own copy has the same gap.
- **Anything before an attach.** With `open --attach` the guard starts when Rastro
  connects.
- **Secrets that nothing identifies.** A token in a script with no name or shape
  that says so is not recognised.

CAPTCHAs, two-factor prompts and bot walls are detected and reported as
`blocked: …`. Rastro never tries to get past them. Google's reCAPTCHA refuses this
browser even when a person solves it: record that part in your own browser with
Chrome's Recorder and bring it in with `rastro flow import`.
