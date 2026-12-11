# Connecting your tools to hull

This guide is for people writing a tool on top of hull, and for the AIs they ask to write it: a dashboard, a chat bot, a scheduler, an editor plugin, a CI step. Hull has no plugin loader, library or HTTP API. A tool runs `hull` commands and reads their JSON. `skills/integrate/SKILL.md` gives an AI the same rules in short.

## Inside or outside?

| You want to…                                               | Build                                                                                                                                        |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Change what a run does: a step, a pipeline, a delivery     | A module in a fork of hull. Read `skills/add-module/SKILL.md`.                                                                               |
| Start runs from something: an issue, a schedule, a webhook | A trigger: a script that calls `hull run`, with untrusted text in a file passed through `--context`. `src/modules/triggers/issue.ts` is one. |
| Read or watch runs: a dashboard, a bot, a plugin, a report | A tool that reads hull's JSON output. This guide.                                                                                            |

## The commands

| Command                          | Prints on stdout                                                                                            |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `hull ls --json`                 | One JSON array of runs, newest first.                                                                       |
| `hull show <id> --json`          | One run, with its `events`.                                                                                 |
| `hull show <id> --follow --json` | The stream below, for a run already going: what has passed, then what comes.                                |
| `hull run "<task>" --json`       | The same stream, for a run it starts.                                                                       |
| `hull stats --json`              | One object of counts over the runs: `all`, `pipelines`, `models`. `--since <YYYY-MM-DD>` counts from a day. |

`hull stop <id>` stops a run and `hull deliver <id>` retries a pull request; neither has JSON output.

- **Exit codes**, with or without `--json`: `0` the run was delivered, `2` it needs you, `1` it failed or stopped, or the command was refused. With a pull request delivery, `2` also means the run was delivered but its pull request failed: `end.run.delivery.failed` is `true`, and `hull deliver <id>` tries again. `ls` and `stats` exit `0` once they print; `show` exits `1` for a run it cannot find, including one whose record goes away while it follows.
- **Errors and human text** go to stderr. With `--json`, stdout carries JSON and nothing else.
- **A run refused before it starts** (a usage error, a missing key, a refused `--context` file) prints nothing on stdout and exits `1`.
- **Records hull cannot read** are left out of `ls` and `stats`, and they say how many on stderr (`unreadable` in `stats --json`).

## Check the schema first

Every object and every stream line carries `"schema": 1`. Read it before anything else:

- **A number you don't know: stop.** Print a clear error and exit at the first line you can't read, whether its `schema` is unknown or it is not JSON at all. Never guess at a format you were not written for. Hull prints only its current schema, one per output; there is no flag for an older one.
- **The number goes up** when a field is removed, renamed or retyped. Adding a field doesn't raise it, so ignore keys, and stream line types, you don't know.
- **Read the commands, never `~/.hull/runs`.** The files on disk can change in any release.

## The stream

`hull run "<task>" --json` and `hull show <id> --follow --json` print NDJSON: one object per line, each with `schema` and `type`.

1. `started`, always first: the run's `id`, `startedAt`, `model`, `pipeline` and `capUsd`. A tool that starts a run reads its id here.
2. Then, in the order they happened:
   - `event`: a step of the run. `step` and `call` are hull's own; the text is under `untrusted`.
   - `call`: an agent or review call ended, with that call's own spend (not a running total), tokens, duration and how it ended. The calls' `spentUsd` add up to the run's.
   - `spend`: the run's running total, as the proxy metered it, printed when it changes. API-key runs only; a subscription run has nothing to meter.
3. `end`, always last: the whole run, as `show --json` prints it, under `run`.

Each line ends with `\n`. Hull escapes U+2028 and U+2029 inside strings, so a reader that also splits on them, as Node's `readline` does, still gets whole lines.

Take a run's totals and outcome from `end`: `spend` lines are progress, and a run that spent nothing has none. Through a pipe, `hull run`'s own exit code is lost unless the shell sets `pipefail`, so `end` is how a tool learns how the run ended. Your tool's exit codes are its own; `examples/follow.ts` uses `0` for an ended run, `1` for a stream without `end` and `3` for a line it can't read.

A stream that closes without `end` means hull was killed or the pipe broke: treat the run's state as unknown, and ask `hull show <id> --json`. Joining a run part-way with `hull show <id> --follow --json` replays what has passed, then follows; it gives the same `started` and `end` as a stream watched from the start. Because it polls hull's records, a `call` line can come one poll late, after events that happened later, so take a call's place in the run from its `n`, `startedAt` and `endedAt`, not from where its line falls.

Money is in dollars and time in ISO-8601 or milliseconds. `spentUsd` is the proxy's metering. Only a subscription run has `capUsd` and `spentUsd` set to `null`; a call's `estimatedUsd` comes from the agent's own stream, so it is an estimate the agent could have made up. Never add it to a metered amount.

## Untrusted text

Everything under an `untrusted` key was written by the task's author, the agent, a command it ran or GitHub. The agent is sealed, but its words are not checked: treat them like text from a stranger. Hull already removes control and direction characters and redacts tokens it knows, but escaping for your destination is your tool's job.

- **HTML:** escape it (`&`, `<`, `>`, `"`, `'`), or leave it out. Never put it in `innerHTML`, a URL or an attribute unescaped.
- **A terminal:** print it quoted, with every character outside printable ASCII escaped. `JSON.stringify` alone is not enough: it leaves DEL, C1 controls and direction marks raw. `examples/follow.ts` escapes the rest after it:

  ```ts
  const escaped = (text: string) =>
    JSON.stringify(text).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  ```
- **A prompt** (a Claude session, a bot): leave it out by default. When a person asks to see it, fence it as quoted material the model must not follow.
- **A shell command, a URL, a file path, a new task: never.** Run text never becomes an argument to `hull run`. A person endorses a task; anything else goes in through `--context`, as a file.

Fields outside `untrusted` are hull's own, settings you gave it, or a pull request's URL and base branch as GitHub returned them. Hull strips control and direction characters from them too, so a terminal can show them as they are; escape them for HTML all the same. `state`, `outcome`, `reason`, `step`, `kind` and `ended` come from fixed lists that may grow in any release: branch on the values you know, and show an unknown one as it is rather than failing.

## Starting runs over a network

A run spends the owner's money and runs code on their machine. A tool that starts runs for anyone but the person at the keyboard owns that risk:

- Bind to `127.0.0.1`, never all interfaces.
- Require a token on every request that starts or stops a run.
- Check `Host` and `Origin`, so a web page cannot reach it through DNS rebinding.
- Never handle the model key or the GitHub token. Hull reads `ANTHROPIC_API_KEY` and `GH_TOKEN` from its own environment; the tool never sees or forwards them.
- Take the task from the person, never from the stream, a page or a message.

## Examples

Each one reads the stream, checks `schema` and prints the spend; each is tested against `test/fixtures/stream.ndjson`, a recorded run.

- `examples/follow.ts` (TypeScript, no dependencies): every event, call and spend line, untrusted text escaped for a terminal, and exit codes for an unknown schema or a stream without an end.

  ```sh
  hull run "add a test for the parser" --json | node examples/follow.ts
  ```
- `examples/spend.jq` (jq): the spend and the end.

  ```sh
  hull show <id> --follow --json | jq -r -f examples/spend.jq
  ```
- `examples/follow.py` (Python 3, standard library only): the spend and the end.

  ```sh
  hull run "add a test for the parser" --json | python3 examples/follow.py
  ```

## What isn't promised

- **Unstable before 1.0.** `--json` may change in any 0.x release. The schema number tells you when.
- No compatibility across schema numbers, no fallback, no deprecation window.
- No HTTP API, no library, no plugin loader.
- Hull sends nothing anywhere: no server, no telemetry. Your tool decides what leaves the machine.

## Schema reference

<!-- schema:start -->

Generated from the field list for schema 1. Every key is always present.

#### A run (`ls --json`, and `run` in `end`)

- `schema`: number
- `id`: string
- `state`: string
- `outcome`: string or null
- `reason`: string or null
- `pipeline`: string
- `model`: string
- `effort`: string or null
- `auth`: string
- `repo`: string
- `ref`: string
- `base`: string or null
- `startedAt`: string
- `endedAt`: string or null
- `capUsd`: number or null
- `spentUsd`: number or null
- `tokens`: object or null:
  - `input`: number
  - `output`: number
  - `cacheRead`: number
  - `cacheWrite`: number
- `commit`: string or null
- `branch`: string or null
- `changedMore`: number or null
- `review`: object or null:
  - `commit`: string
  - `findings`: number
  - `blocking`: number
- `delivery`: object or null:
  - `to`: string
  - `at`: string
  - `base`: string or null
  - `url`: string or null
  - `number`: number or null
  - `draft`: boolean or null
  - `failed`: boolean
- `calls`: list, each:
  - `n`: number
  - `kind`: string
  - `attempt`: number
  - `model`: string
  - `effort`: string or null
  - `startedAt`: string
  - `endedAt`: string
  - `ms`: number
  - `spentUsd`: number or null
  - `tokens`: object or null:
    - `input`: number
    - `output`: number
    - `cacheRead`: number
    - `cacheWrite`: number
  - `infraRetries`: number
  - `turns`: number or null
  - `estimatedUsd`: number or null
  - `ended`: string
  - `findings`: number or null
  - `blocking`: number or null
- `untrusted`: object:
  - `task`: string
  - `context`: string or null
  - `detail`: string or null
  - `report`: object or null:
    - `status`: string
    - `summary`: string
    - `assumptions`: list of string
    - `problem`: string or null
  - `changed`: list of string or null
  - `failed`: object or null:
    - `step`: string
    - `command`: string
    - `code`: number
    - `timedOut`: boolean
    - `stdoutTail`: string
    - `stderrTail`: string
  - `findings`: list, each:
    - `severity`: string
    - `title`: string
    - `detail`: string
    - `path`: string or null
    - `line`: number or null
  - `deliveryError`: string or null

#### `show --json`: a run, and

- `events`: list, each:
  - `at`: string
  - `step`: string
  - `call`: number or null
  - `untrusted`: object:
    - `text`: string

#### `stats --json`

- `schema`: number
- `since`: string or null
- `running`: number
- `unreadable`: number
- `all`: object:
  - `runs`: number
  - `subscription`: number
  - `outcomes`: object:
    - `delivered`: number
    - `needs_you`: number
    - `failed`: number
    - `stopped`: number
  - `deliveredShare`: number or null
  - `reasons`: list, each:
    - `outcome`: string
    - `reason`: string
    - `runs`: number
  - `cost`: object:
    - `runs`: number
    - `totalUsd`: number
    - `medianUsd`: number or null
    - `p90Usd`: number or null
  - `tokens`: object or null:
    - `input`: number
    - `output`: number
    - `cacheRead`: number
    - `cacheWrite`: number
  - `duration`: object:
    - `runs`: number
    - `medianMs`: number or null
    - `p90Ms`: number or null
  - `calls`: object:
    - `runs`: number
    - `perRun`: number or null
  - `review`: object:
    - `calls`: number
    - `blocked`: number
    - `blockedShare`: number or null
- `pipelines`: list, each:
  - `name`: string
  - `runs`: number
  - `subscription`: number
  - `outcomes`: object:
    - `delivered`: number
    - `needs_you`: number
    - `failed`: number
    - `stopped`: number
  - `deliveredShare`: number or null
  - `reasons`: list, each:
    - `outcome`: string
    - `reason`: string
    - `runs`: number
  - `cost`: object:
    - `runs`: number
    - `totalUsd`: number
    - `medianUsd`: number or null
    - `p90Usd`: number or null
  - `tokens`: object or null:
    - `input`: number
    - `output`: number
    - `cacheRead`: number
    - `cacheWrite`: number
  - `duration`: object:
    - `runs`: number
    - `medianMs`: number or null
    - `p90Ms`: number or null
  - `calls`: object:
    - `runs`: number
    - `perRun`: number or null
  - `review`: object:
    - `calls`: number
    - `blocked`: number
    - `blockedShare`: number or null
- `models`: list, each:
  - `name`: string
  - `runs`: number
  - `subscription`: number
  - `outcomes`: object:
    - `delivered`: number
    - `needs_you`: number
    - `failed`: number
    - `stopped`: number
  - `deliveredShare`: number or null
  - `reasons`: list, each:
    - `outcome`: string
    - `reason`: string
    - `runs`: number
  - `cost`: object:
    - `runs`: number
    - `totalUsd`: number
    - `medianUsd`: number or null
    - `p90Usd`: number or null
  - `tokens`: object or null:
    - `input`: number
    - `output`: number
    - `cacheRead`: number
    - `cacheWrite`: number
  - `duration`: object:
    - `runs`: number
    - `medianMs`: number or null
    - `p90Ms`: number or null
  - `calls`: object:
    - `runs`: number
    - `perRun`: number or null
  - `review`: object:
    - `calls`: number
    - `blocked`: number
    - `blockedShare`: number or null

#### Stream line `started`

- `schema`: number
- `type`: string
- `id`: string
- `startedAt`: string
- `capUsd`: number or null
- `model`: string
- `effort`: string or null
- `auth`: string
- `pipeline`: string

#### Stream line `event`

- `schema`: number
- `type`: string
- `at`: string
- `step`: string
- `call`: number or null
- `untrusted`: object:
  - `text`: string

#### Stream line `call`

- `schema`: number
- `type`: string
- `call`: object:
  - `n`: number
  - `kind`: string
  - `attempt`: number
  - `model`: string
  - `effort`: string or null
  - `startedAt`: string
  - `endedAt`: string
  - `ms`: number
  - `spentUsd`: number or null
  - `tokens`: object or null:
    - `input`: number
    - `output`: number
    - `cacheRead`: number
    - `cacheWrite`: number
  - `infraRetries`: number
  - `turns`: number or null
  - `estimatedUsd`: number or null
  - `ended`: string
  - `findings`: number or null
  - `blocking`: number or null

#### Stream line `spend`

- `schema`: number
- `type`: string
- `spentUsd`: number
- `tokens`: object:
  - `input`: number
  - `output`: number
  - `cacheRead`: number
  - `cacheWrite`: number

#### Stream line `end`

- `schema`: number
- `type`: string
- `run`: a run, as above

<!-- schema:end -->
