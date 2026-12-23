# Investigate

Every action has a number (`#4`) and every request an id (`r31`). They keep working
after the browser is closed.

## From an action

```bash
rastro effects 4             # its requests, cookies, storage, messages, changes
rastro effects 4 --all       # also what could not be tied to it
rastro snapshot 4 --before   # the view at that moment, or --after
rastro trace --action 4      # every event, in order
```

## From a request

```bash
rastro request r31           # headers, body and answer, in brief
rastro request r31 --full    # the complete answer, saved to a file
rastro request r31 --curl    # as a command, with its secrets hidden
```

## From a value

```bash
rastro trace --find "19,90"          # where it was sent or received
rastro trace --url /api/cart --method POST
rastro trace --status 4xx            # or failed, pending, 404
```

`--find` searches the text with its secrets already hidden, so it cannot confirm
one.

`rastro console` shows the messages since the last action started (`--all` for the
session). `rastro cookies` and `rastro storage` show the state with its values
hidden.

## Reading what it says

- `background`: the page's own polling or analytics. `unattributed`: Rastro could
  not tell whose it is, and says so instead of guessing.
- `pending` or `no answer yet`: the request left and nothing came back. It may
  have been processed.
- `body not available: …`: the reason follows.

## Take it out

```bash
rastro report session.html       # one page for a person: what was done, sent and blocked
rastro export har session.har    # any HAR viewer
rastro export perfetto t.json    # ui.perfetto.dev
```

`export pw-trace` needs a session opened with `--pw-trace`, and `--reveal`, because
Playwright's trace cannot be masked.
