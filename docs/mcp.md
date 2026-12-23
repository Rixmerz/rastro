# MCP

`rastro mcp` serves the same operations as tools. Use it for a client that has no
terminal: an agent with one spends less with the command line.

```bash
claude mcp add rastro -- rastro mcp
```

```json
{ "mcpServers": { "rastro": { "command": "rastro", "args": ["mcp"] } } }
```

Tools cover opening and reading pages, acting, filling several fields, running
several steps, waiting, investigating, routines, flows and site maps. Each is
marked as reading, writing or destructive, and unknown arguments are errors.

## Sessions

A client that names no session gets one of its own and is told its name, so two
clients do not share a browser by accident. `rastro mcp -s work` fixes it.

## What the person allows

The agent on the other side cannot go past these flags or the
[policy file](safety.md#the-policy-file):

```bash
rastro mcp --allow-write shop.test --allow-hosts shop.test --allow-upload ~/uploads \
  --allow-profile brave:Work
```

Allowing every site, opening local files and borrowing a profile need a flag here.

- `--routines-only` leaves only the routines that a person approved with `rastro
  routine trust <name>`.
- `--routines catalog` keeps the two general routine tools, and `--routines off`
  removes them.

## Over HTTP

```bash
rastro mcp --http                      # http://127.0.0.1:7713/mcp
```

```json
{
  "mcpServers": {
    "rastro": {
      "type": "http",
      "url": "http://127.0.0.1:7713/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

- Every request needs the token: `RASTRO_MCP_TOKEN`, or the one kept in
  `~/.local/share/rastro/mcp-http.token`. The server prints where it is, never what
  it is.
- It listens on this machine only, and checks the `Host` header. `--host 0.0.0.0`
  works and warns: whoever has the token drives your browser.
- Up to 32 clients at once, each with its own MCP session.
- Links to files (`file://`) refer to the machine where the server runs.
- HTTP serves the 2025 protocol, with sessions. stdio also serves the 2026 one.
