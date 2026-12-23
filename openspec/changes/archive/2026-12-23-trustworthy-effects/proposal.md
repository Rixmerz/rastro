# Trustworthy effects

## Why

An analysis of 0.5.0 on its fixture site, with a server that wrote down what it
received, found 163 problems. The ones that matter most share a shape: the line an
agent reads was not true.

- `no effects` was printed for a card that was declined, for a double click whose
  second request arrived late, and for writes sent by a worker.
- 14 of 24 ways to send a write went past the write guard, and its line still said
  that nothing had left.
- A flow went through a CAPTCHA, a failed flow ended with exit code 0, and an HTTP
  recipe that lost its answer was sent again by the browser.
- `flow link` accepted recipes with a value of the recording frozen inside.
- A flood pressed «Eliminar todo» and reported `done` with half of the site
  missing.

## What changes

- An action line covers messages, storage, control states and late requests, and
  says what was not seen.
- One guard for the whole browser. Rules with method, port and path; a write that
  waits for a person; a policy file that no command can go over.
- Dialogs that ask something are dismissed unless the agent answers them.
- A recipe is trusted after two browser runs with different values of every
  parameter, never because the server answered.
- A flood judges danger by the request a control makes, and starts its map with
  what is missing.
- MCP tools for everything the command line does, with strict arguments and one
  session for each client.

## Impact

Breaking changes are listed in the changelog of 0.6.0. The traces, flows and
routines of 0.5.0 still open. Recipes have to be linked again.
