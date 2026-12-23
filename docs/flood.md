# Mapping a whole site

`rastro flood` explores a site by script, with no model in the loop. It opens
every screen it can reach, presses every control once, records which requests each
one makes, and leaves a map to read in one go.

```bash
rastro -s shop open https://shop.test/login      # log in once, by hand or with a routine
rastro -s shop flood https://shop.test/ --workers 4 --depth 3
rastro flood show shop-test                      # the map
rastro flood show shop-test E7                   # one endpoint: who calls it, with samples
rastro flood show shop-test S4                   # one screen: each control and where it leads
rastro flood resume shop-test --from S4 --depth +2
```

The last line says how complete it is:

```text
demo: limit (some elements failed) · 2 levels · 3 states · 12 actions · 5 endpoints (1 writes, 1 not sent) · 1 unexplored · left out: 1 failed, 1 dangerous, 1 robots.txt, 1 hidden · 15s
```

`done` means that nothing failed and nothing was left. The map starts with `Not in
this map`: what is missing, how many and why.

## What it does to the site

- **It sends no writes.** They are blocked, and the map keeps their method,
  address and field names.
- **Dangerous controls are pressed with the network cut.** Deleting, paying,
  approving, sending and logging out are recognised by the request they try to
  make, by the confirmation they ask for, and by their name in 13 languages. Their
  request is in the map as `not sent`. `--skip` adds names, and `--include "name"`
  presses one for real, with writes still blocked.
- **It stays on the server of the first address** and its `www.` twin. `--hosts
  api.shop.test,*.shop.test` adds others, which also get the session's cookies.
- **It goes slowly.** By default 2 actions a second for each host, across workers
  and floods, with waits after a 429 or a 503. A host that puts up a bot wall
  twice is left alone.
- **It follows robots.txt** unless `--ignore-robots`, and identifies itself as
  `rastro` when it fetches it.
- **It never fills a password.** Other fields get neutral values
  (`flood@example.test`), or nothing with `--no-fill`.

## Screens, not addresses

`/orders/1` and `/orders/2` are one screen, and a dialog opened in place is
another. Long families of sibling links are sampled: if the samples look alike
they are folded and counted, and if they differ all of them are visited. A button
repeated in a list is tried once.

A request started by a timer up to two seconds after a click belongs to that
click. A later one is given to the last control pressed and marked as a guess.

## Workers

Each worker is a session (`flood-<name>-w1`, …) that starts with the login of the
session you run `flood` from. When the flood ends their profiles are deleted, and
their traces stay, so `rastro -s flood-shop-test-w1 request r3` keeps working
until `rastro flood rm shop-test`. If the workers get a login page where you do
not, the flood stops and says so.

## Limits and files

`--depth 3`, `--budget 300` controls, `--time 10m`, `--rate 2`, `--concurrency 2`,
`--workers 2`. `--detach` runs it in the background; `flood status`, `list` and
`stop` follow it, and Ctrl-C stops it in order. An existing map needs `resume`,
another `--name`, or `--force`.

Maps live in `~/.local/share/rastro/floods/<name>/` as `map.json` and `map.md`.
`map.json` keeps complete addresses, because `resume` needs them; it can be read
only by you.
