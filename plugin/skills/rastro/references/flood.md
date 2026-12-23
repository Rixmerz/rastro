# Map a whole site

For understanding a site: its screens, controls and API calls. For one task on it,
browse or use a routine. It runs without you and costs time, not tokens.

```bash
rastro flood https://shop.test --detach -s shop    # starts with the login of session shop
rastro flood status shop-test
rastro flood show shop-test                        # about 4k tokens
rastro flood show shop-test E7                     # one endpoint: who calls it, samples
rastro flood show shop-test S4                     # one screen: each control, where it leads
rastro flood resume shop-test --from S4 --depth +2
```

- Read `Not in this map` first. `done` means nothing failed or was left; any other
  status names what is missing, and your answer should too.
- Writes are never sent, and dangerous controls (delete, pay, send, log out) are
  pressed with the network cut, so their endpoints appear as `not sent`.
- It stays on the host of the address. Add others with `--hosts api.shop.test`.
- Use `--include` and `--ignore-robots` only when the user asked for them.
- A host marked `blocked` ends there: report it.

Each sample names its worker session, and its traces stay after the flood:
`rastro request r311 --curl -s flood-shop-test-w2`. `rastro flood rm shop-test`
removes everything.
