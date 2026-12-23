# The format of a flow

YAML. A bare name lives in `.rastro/flows/` if the project has it, else in
`~/.config/rastro/flows/`.

```yaml
name: publish
tool:                              # only for a routine
  description: Uploads a file to a course
  effect: write                    # read, write or destructive
  allowWrite: [school.test]
  allowUpload: [~/material]
params:
  course: { type: integer, description: Id of the course }
  file: { type: path, description: The file to publish }
  password: { secret: true, from: "secret:school.password" }
steps:
  - open: https://school.test/login
  - fill: { label: Password }
    value: "{{password}}"
  - click: { role: button, name: Sign in }
    expect: { url: /home }
  - goto: https://school.test/course/{{course}}
  - if: { text: Accept cookies }
    then:
      - click: { role: button, name: Accept }
  - upload: { label: Attachment }
    value: "{{file}}"
  - click: { role: button, name: Publish }
    dialog: accept
    expect: { requests: ["POST /api/files 2xx"] }
  - capture: { request: "GET /api/files 2xx", json: "items[*]", fields: { id: id, name: name } }
    as: files
```

| Steps | They take |
|---|---|
| `open` `goto` | an address |
| `back` `forward` `reload` | `true` |
| `click` `dblclick` `hover` `check` `uncheck` | a target; clicks also `button`, `modifiers` |
| `fill` `type` `select` `upload` | a target and `value`, or `values` for several |
| `press` | a key, and maybe `target` |
| `drag` | a target, and `to` |
| `scroll` | a direction, `50%`, or `into view` with `target`; maybe `until: text` |
| `tab` | `{ url: /path/* }` |
| `wait` | `text`, `gone`, `url`, `download: true`, `ms` |
| `assert` `if` | `text`, `url` or `request` |
| `read` | `region` or `target`, `find`; name it with `as` |
| `capture` | `request`, `json`, `fields`, `pages`; name it with `as` |

- **Target**: `role` and `name` first; then `label`, `text`, `testId`, `id`, `css`.
  `row` picks the row of a table by its text, `frame` a frame. Two matches stop the run.
- **Request pattern**: `METHOD path status`, with `*` and `2xx`.
- Put an `expect` with the write on the step that saves. Without it, a site that
  answers 200 and saves nothing looks fine.
- Prefer `wait: { text: … }` to `wait: { ms: … }`.
- An unknown field is an error.

## Run and repair

```bash
rastro flow check publish --param course=5 --param file=~/material/a.pdf
rastro flow run publish --param course=5 --param file=~/material/a.pdf
```

- `check` sends no writes. Exit 1 names the step that no longer fits: `rastro view`
  there and correct its target.
- After a failed `run`, read its `writes:` before anything else. Continue with
  `--from <n>` if they are fine; do not start again.
- Exit 3 means a CAPTCHA, a one-time code or a login that needs the person.
