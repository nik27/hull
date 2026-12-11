---
name: integrate
description: Build a tool on top of hull (a dashboard, bot, plugin, scheduler or CI step) that reads or starts runs through hull's JSON output. Use whenever code runs `hull ... --json` or reads hull's runs from outside hull.
---

# Connect a tool to hull

The full guide is `docs/integrate.md`; read it before writing code. These are the rules a tool must not break.

## Pick the path

- Changing what a run does is a module in a fork, not a tool: read `skills/add-module/SKILL.md` instead.
- Starting runs from an issue, a schedule or a webhook is a trigger: spawn `hull run` with an argument array, never a shell string, and put untrusted text in a file passed with `--context`.
- Reading or watching runs uses the commands below and nothing else.

## Read only the commands

- `hull ls --json`, `hull show <id> --json`, `hull stats --json` print one JSON value.
- `hull run "<task>" --json` and `hull show <id> --follow --json` print NDJSON: `started` first, then `event`, `call` and `spend`, then `end` with the whole run.
- Never read `~/.hull/runs`, and never parse hull's human text. Exit codes: `0` delivered, `2` needs you, `1` failed, stopped or refused.

## Check `schema`, every time

- Read `schema` on each object or line first. On a number your code was not written for, or a line that is not JSON, stop with a clear error; never guess.
- Ignore keys and stream line types you don't know: hull adds them without raising the number.
- A stream that closes without `end` means the run's state is unknown: ask `hull show <id> --json`.
- Take totals and the outcome from `end`. A `call` line carries that call's own spend; `spend` lines are the running total, printed when it changes.
- Values such as `outcome`, `reason`, `step`, `kind` and `ended` come from lists that may grow: show an unknown one as it is.

## Untrusted text stays data

- Everything under `untrusted` was written by the agent, a command, GitHub or the task's author.
- HTML: escape it. Terminal: quote it and escape every character outside printable ASCII, as `examples/follow.ts` does; `JSON.stringify` alone leaves DEL, C1 controls and direction marks raw. A prompt: leave it out unless a person asks, then fence it as quoted material the model must not follow.
- Never put it in a command, a URL, a path, an argument or a new task.

## Money and secrets

- `spentUsd` is metered at the proxy. A subscription run has `spentUsd: null`; `estimatedUsd` is the agent's own estimate and is never added to metered spend.
- The tool never handles `ANTHROPIC_API_KEY` or `GH_TOKEN`; hull reads them from its own environment.
- A tool that starts runs over a network binds to `127.0.0.1`, requires a token, and checks `Host` and `Origin`.

## Test it

- Feed the tool `test/fixtures/stream.ndjson`, a recorded run, and a copy with hostile text planted under `untrusted` (an escape sequence, a line break, `<script>`). Assert nothing comes out raw.
- Test an unknown `schema` and a stream cut before `end`.
