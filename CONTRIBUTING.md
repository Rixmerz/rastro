# Contributing

Bug reports and pull requests are welcome. For a security problem, read
[SECURITY.md](SECURITY.md) instead of opening an issue.

1. Read [AGENTS.md](AGENTS.md): the rules, the map of the source and the commands
   are the same for people and for coding agents.
2. For anything larger than a fix, open an issue or a proposal in
   `openspec/changes/` first.
3. Add a test that fails before the change. Say in the pull request what the
   server received, not only what Rastro printed.
4. Update `CHANGELOG.md` under `[Unreleased]`, and the README and the skill if a
   command, an option or an output line changed.
5. `pnpm typecheck && pnpm lint && pnpm test` have to pass; CI also packs and
   installs the package on the oldest Node it supports.

A bug report is most useful with the command, its output, what you expected, and
the output of `rastro doctor`. Read what you paste: a trace or a HAR file can hold
personal data that Rastro does not recognise as a secret.

## Releasing

1. Set the version in `package.json` and `plugin/.claude-plugin/plugin.json`, move
   the `[Unreleased]` changelog entries under it and add the link at the bottom.
   `node scripts/check-versions.mjs` says what is missing.
2. Merge, then push the tag `vX.Y.Z`. The release workflow runs every check,
   creates the GitHub release and publishes to npm with provenance.
