# The browser

Each session has its own profile, kept between runs. These options change where it
comes from and how it presents itself.

## Your own profile

```bash
rastro profiles                                       # which ones can be borrowed
rastro open https://mail.test --profile brave:Work -s mail
rastro close -s mail                                  # give it back
```

A borrowed profile has your logins, so what is written goes out in your name. No
write is allowed by default here either. `rastro profile use brave:Work
--allow-write mail.test -s mail` remembers the profile and its permissions for the
session.

Chromium lets one process use a profile at a time, so that browser has to be
closed first. Rastro says so and never closes it. It gives your tabs back at the
end, does not touch your preferences, and launches the browser that owns the
profile.

`--copy` works on a temporary private copy, with the browser still open. The copy
is deleted when the session closes.

## A browser that is already open

```bash
rastro open --attach chrome            # or a debugging port, or a ws:// address
```

Rastro works in a tab of its own and leaves the browser open. Your tabs appear as
`p1`, `p2`… in `rastro tabs`, and `rastro tabs select p1` takes one over. The guard
covers what happens after attaching; before that it saw nothing. Only a browser on
this machine can be attached.

## A login for another machine

```bash
rastro session export login.json       # cookies and storage: whoever has it is you
rastro session import login.json
```

## Local pages and phones

`open` takes `localhost:3000`, `example.com` or a file such as `./index.html`, whose
folder has to be allowed with `--allow-file`.

```bash
rastro open localhost:5173 --mobile
rastro viewport 820x1180 --mobile      # changes the live session, tabs included
rastro viewport desktop
```

## Settings

| Option of `open` | For |
|---|---|
| `--locale es-CL`, `--timezone Europe/Madrid`, `--geolocation 40.4,-3.7` | where it says it is |
| `--color-scheme dark`, `--viewport 1440x900`, `--user-agent …` | how it looks |
| `--permissions clipboard-read,notifications` | what pages may use without asking |
| `--proxy http://host:port` | the browser, recipes and maps of the session |
| `--http-auth user:secret:<name>` | HTTP login, for the site opened only |
| `--header "Name: value"` | sent to **every** site: never put a token here |

The harmless ones can live in a `rastro.config.yaml` in the project:

```yaml
locale: es-CL
timezone: America/Santiago
colorScheme: dark
viewport: 1440x900
```

Proxy, credentials, permissions, allowlists and profiles are refused there, because
a repository should not be able to set them for you.
