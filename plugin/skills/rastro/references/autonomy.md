# Without anyone watching

## Permissions

By default writes are blocked everywhere, local files are closed and uploads come
from nowhere. The user says what is allowed.

```bash
rastro open https://shop.test --allow-write shop.test --allow-upload ./photos
rastro allow --write shop.test/cart      # widens a running session, once the user agreed
```

| You see | It means | Do |
|---|---|---|
| `1 write blocked (shop.test)` | the site received nothing | stop, name the site and the request |
| `write held, not sent: w1 POST …` | it waits for a person | show it to the user, then `rastro approve w1` or `rastro deny w1` as they say |
| `not allowed by the policy` | the user's policy forbids it | report it; do not look for another way |

## Dialogs

`confirm`, `prompt` and "leave this page?" are dismissed, and the line says what
was asked. When the goal calls for a yes, `rastro dialog accept` (or `rastro dialog
accept "text"`) answers the next action only. Repeat the action after it.

## Downloads and tabs

A download prints its full path and size. `downloading «big.bin»` means it is not
finished: `rastro wait --download`. A new tab is announced and not entered:
`rastro tabs select t2`.

## When something does not answer

- `e5 is covered by «…»`: close what covers it, or `rastro press e5 Enter`.
- An action on a control gives up after 5 seconds; `--timeout-ms` changes that.
  What it had already sent is in the line.
- `page not responding`: `rastro tabs close t1`. If that is not enough, `rastro
  kill` and open again; the history is kept.
- After a crash the tab comes back at its address, and the next line says so.
- `rastro doctor` checks the browser, the keyring and the display.

## Blocked pages

For `captcha`, `2fa` and `bot-block`, stop and tell the user. A two-factor code is
theirs to type, in a window opened with `--headed`. Google's reCAPTCHA refuses this
browser even when a person solves it: that part can be recorded in the user's own
Chrome with its Recorder and brought in with `rastro flow import`.

## The user's browser

`rastro profiles` lists the profiles that can be borrowed. `IN USE` means the user
has to close that browser; ask them. `--copy` works on a temporary copy instead,
and `open --attach` joins a browser that is already open, with the guard on from
that moment only. Say in whose name you are acting, and `rastro close` at the end.
