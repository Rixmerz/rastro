# Routines

A routine is a saved task with typed parameters. If one fits, run it instead of
browsing.

```bash
rastro routine list
rastro routine show publish
rastro routine run publish --param course=12345 --param file=~/notes.pdf
```

## Read the result

| It says | Do |
|---|---|
| `ok` and its `writes:` | it is done. Do not run it again to make sure |
| `retry is safe` | nothing was written. Fix the cause and run it again |
| `do NOT retry` | something may exist already. Check the site first |
| `needs approval` | a person has to run `rastro routine trust <name>` |
| `recipe: does not send what the browser sent` | the site changed. It ran in the browser; tell the user to link it again |

Data that a routine returns comes after the `ok` line. That is the answer.

## Make one

1. Do the task once, then `rastro flow save publish --from 12 --to 18`. Or a person
   records it: `rastro record start <url>`, `rastro record stop --save publish`.
2. Add a `tool:` block, and turn what changes into `params` with a type and a
   description (`flows.md`). Passwords use `from: secret:<name>`.
3. `rastro flow check publish` goes through it with the writes cut.
4. Run it. A good run of those exact bytes makes it a tool; an edit takes that
   away.

Leave judgment out of it. Which folder a file belongs in is a parameter.

## Without a browser

```bash
rastro flow link publish --param ...      # runs it once for real
rastro routine run publish --param ...    # a second run with other values verifies it
rastro flow emit publish --lang ts        # a client for other code, or --lang py
```

A recipe is trusted only after two browser runs with different values of every
parameter. From then on it is used by itself, and one mismatch disables it. If
linking is refused, the reason names the value or the step, and the routine keeps
working in the browser.
