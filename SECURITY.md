# Security

Rastro drives a browser with real sessions, so a hole here can send something in
your name or reveal a password. Please report it privately:

**[Report a vulnerability](https://github.com/Rixmerz/rastro/security/advisories/new)**
(GitHub's private channel). Do not open a public issue.

Useful in a report: the version (`rastro --version`), the commands or the page
that show it, and what the server or the output received. Please use a page and
an account of your own.

Only the latest release is fixed.

## What counts

- A write that reaches a host nobody allowed, or that leaves without a trace.
- A password, token or cookie printed or saved without `--reveal`.
- Text chosen by a page that runs as code, forges Rastro's own output or changes
  what the agent is allowed to do.
- An agent widening its own limits.
- Another local user reading or driving a session.

## What Rastro does not promise

- Reading is open by default: an allowed page can still send data out in the
  address of a GET. Limit the hosts a session may visit when that matters.
- Any process running as you can read what Rastro stores, like your browser's own
  profile.
- A browser extension you install in a profile is trusted code.
