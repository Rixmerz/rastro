# Configuration

## Files

| Path | What |
|---|---|
| `~/.local/share/rastro/sessions/<name>/` | profile, trace, downloads and screenshots of a session |
| `~/.local/share/rastro/floods/<name>/` | site maps |
| `~/.config/rastro/flows/` | flows and routines, for every project |
| `./.rastro/flows/` | flows of this project, used first when the folder exists |
| `~/.config/rastro/policy.yaml`, `/etc/rastro/policy.yaml` | [what sessions may do](safety.md#the-policy-file) |
| `./rastro.config.yaml` | [language, size and similar](browser.md#settings) for this project |

Everything is readable only by you.

## Environment variables

| Variable | What it sets | Default |
|---|---|---|
| `RASTRO_CHROMIUM` | the browser to run | the first one installed |
| `RASTRO_SESSION` | session name | `default` |
| `RASTRO_HOME` | data folder | `~/.local/share/rastro` |
| `RASTRO_FLOWS` | folders with flows, separated by `:` | the two above |
| `RASTRO_POLICY` | one more policy file, which can only add limits | |
| `RASTRO_QUIET_MS` | calm needed to consider an action finished | `200` |
| `RASTRO_CALL_TIMEOUT_MS` | how long a command waits for its answer | `120000` |
| `RASTRO_ROUTINE_TIMEOUT_MS` | how long a flow or a routine may take | `900000` |
| `RASTRO_IDLE_MS` | unused time after which a session closes itself | `3600000` |
| `RASTRO_BORROWED_IDLE_MS` | the same, on a borrowed profile or browser | `900000` |
| `RASTRO_TRACE_MAX_MB` | size of a session's trace; the oldest details go first | `512` |
| `RASTRO_JSON_MAX` | characters of a `--json` answer; `0` for no limit | see `truncated` |
| `RASTRO_MCP_TOKEN` | token of `rastro mcp --http` | a generated one |
| `RASTRO_COOKIES` | cookie file for an emitted client | |
| `RASTRO_EXTENSIONS` | unpacked extensions to load, separated by `:` | |
| `RASTRO_NO_SANDBOX` | `1` runs Chromium without its sandbox, with a warning | |
| `RASTRO_KEEP_GPU_ENV` | `1` keeps the NVIDIA variables that are removed on Linux | |

## Sessions and disk

Each session has a daemon, which starts by itself.

```bash
rastro status                      # running, busy or stopped
rastro close -s shop               # in order
rastro kill -s shop                # when it does not answer
rastro gc --older-than 30d         # old traces; logins stay
rastro purge shop --yes            # everything of a session, logins included
```

A command that is interrupted stops its action. `busy` means the session is doing
something else: commands wait their turn.

## Containers

`examples/docker/Dockerfile` runs as a normal user with the browser's sandbox on.
As root, Chromium does not start with it: run as another user, or accept
`RASTRO_NO_SANDBOX=1` for pages you trust. A window (`--headed`, `record start`)
needs a display, or `xvfb-run`.
