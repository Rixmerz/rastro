# Recipes and clients: a flow without a browser

`rastro flow link` turns a [flow](routines.md) into the HTTP requests behind it.

```console
$ rastro flow link add-note --param title=First --param section=Tasks
linked 2 requests (1 writes) from actions #1-#4
forms filled in from the page of each run: q2 from q1
extracted per run: s
saved to …/flows/add-note.link.yaml
not verified yet: needs a browser run with other values of title, section
```

**Linking runs the flow once for real**, with its real effects, unless you give it
an earlier run with `--from` and `--to`. That run has to be from the open session,
because `close` takes the values out of the trace (`close --keep-raw` leaves them).

## When a recipe is trusted

A recipe that worked once may have a value frozen inside. So it is verified only
when it matches what the browser sent in **two runs with different values of every
parameter**. The link is the first. Every good browser run after it is compared,
without sending anything more:

```console
$ rastro routine run add-note --param title=Second --param section=News
add-note ok · 4 steps
writes: POST /note 303 → /notes/7
recipe: sends what the browser sent; verified, so auto runs it over http

$ rastro routine run add-note --param title=Third --param section=Tasks
add-note ok · 2 steps · http
```

One mismatch disables the recipe until it is linked again. So does changing the
flow. An answer over HTTP proves nothing, however good it looks.

`--engine auto`, the default, uses HTTP when the recipe is verified. It goes back
to the browser only while no write has left. A write with no answer counts as sent:
the run stops and says so.

## What it understands

- Hidden form fields, tokens and draft ids that change on every run: they are read
  again from the answer that gave them.
- Parameters inside addresses, forms, JSON, dates, prices and file uploads.
- Cookies, shared with the session and with the clients under a lock.
- Idempotency keys and times, made anew on each run.

It refuses to link what it cannot repeat honestly: a parameter that appears in no
request, a value it could only find by position, steps with `if` or `read`,
requests signed by the page, CAPTCHAs, WebSocket writes and beacons. Those flows
keep running in the browser.

## Lists of several pages

Say how many pages to follow:

```yaml
- capture: { request: "GET /api/rows* 2xx", json: rows, pages: 5 }
  as: rows
```

The browser and HTTP return the same rows, and a list that was cut says so.

## Credentials

Known secrets, cookies and any field with a credential's name are refused, also
when encoded or hashed. Fixed texts of the flow do go into the file, so read a
recipe before sharing it. It is written readable only by you.

## Clients

```bash
rastro flow emit add-note --lang ts     # add-note.client.mts, for Node 22.18 or later
rastro flow emit add-note --lang py     # add_note_client.py, standard library only
```

```python
from add_note_client import add_note
result = add_note({"title": "Milk", "section": "Tasks"},
                  cookie_file="~/.local/share/rastro/sessions/default/cookies.json")
```

A client runs the engine that Rastro runs, copied into the file; Python has a port
that is tested against the same cases. It is one file with no dependencies.

- The session comes from the caller: a Cookie header (`--cookie`, `$COOKIE`) or a
  Rastro session (`--cookie-file`, `$RASTRO_COOKIES`). Cookies go only to their
  own site.
- Keyring parameters are read from environment variables, listed at the top of the
  file.
- On failure, `ReplayError.writes` lists what was already sent.
- A stale recipe is refused and an unverified one is marked in the file.
