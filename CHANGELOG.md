# Changelog

Each version is a tag and a [GitHub release](https://github.com/nik27/hull/releases). Before 1.0, any 0.x release may change the CLI, the JSON output or the module interface.

## 0.5.0

Hull installs with Homebrew on macOS and Linux.

### Added

- `brew install nik27/tap/hull`. Homebrew brings the Node and git hull needs.
- `hull --version` prints the version, and `hull --help` or `-h` prints the usage. Both exit 0.
- `hull doctor` shows the path of the Node that ran it.
- A contributing guide, a security policy, a code of conduct and this changelog.

### Changed

- Every command but `doctor` refuses to start on a Node outside `>=26.13 <27`, and names the Node it found. A Node too old to read TypeScript gets that message from every command, not a stack trace.

## 0.4.2

### Fixed

- On Linux, a clock change no longer makes a live run look dead. Before, it could show the run as failed and let the next `hull run` remove its containers. **Upgrading on Linux:** a run still going under an older version reads as dead to this one, so let runs finish first.
- The kernel refuses a container on a network that isn't for its role: agents join the sealed network only, setup its own network only, and checks none.
- No step can take the address of the run's proxy, whatever starts first.
- The subscription tunnel's memory limit is 512 MiB, down from 1 GiB.

## 0.4.1

An agent can no longer pass verify by changing what verify runs.

### Changed

- For forks: `attempts()` and `reviewRound()` take `{ instruction, locked }` in place of an instruction string, and `ctx.agent()` takes `locked`, the paths a call must leave as they are.
- The `bugfix` pipeline locks its failing test for every later call.

### Fixed

- A run ends `needs_you: checks_changed` when the result changes test, lint, type-check or build config, the scripts or check settings of a `package.json`, or a file the verify commands name, directly or through `package.json` scripts.
- The same goes for setup files a test runner loads by name (such as `conftest.py` or `jest.setup`), a new `package.json` a verify command would pick up, and a script under `test/` that verify runs. Hull does not follow what those files load in turn: list that under `refused` in `.hull.json`.

## 0.4.0

Every run records what each call cost, and other tools can read runs as JSON.

### Added

- Each agent and review call is recorded with its model, time, spend, tokens, turns and how it ended. `hull show` lists them, and spend updates while a call runs.
- `--json` on `hull ls`, `hull show` and `hull run`. `hull run --json` and `hull show <id> --follow --json` print a live NDJSON stream. Every object carries `"schema": 1`.
- `hull stats` counts runs overall, by pipeline and by model, with `--since <YYYY-MM-DD>` and `--json`.
- An integration guide and skill for tools built on hull, and example run followers in TypeScript, jq and Python.

### Changed

- `ls`, `show` and `stats` skip a run record they can't read and say how many they left out.
- A pipeline that starts an agent or review call while another runs fails, instead of charging its spend to the wrong call.
- The issue trigger cuts an issue to 32 KiB, and passes Ctrl-C on to hull.

### Fixed

- A cost that isn't a finite number in the agent's stream no longer makes the run unreadable.
- An issue with a long log no longer stops the issue trigger from starting a run.

## 0.3.0

Draft pull requests, pipelines you can add, and an open-source licence.

### Added

- `hull run --deliver github` opens a draft pull request for a delivered run, and `hull deliver <id>` opens or finds it again. The agent's text in it is fenced, and a token in it stops the push.
- `hull run --pipeline <name>` picks a pipeline. `bugfix` writes a failing test first, then the fix.
- `hull run --context <file>` passes an issue or a log to the agent as quoted material it must not follow.
- A trigger that starts a bug-fix run from a GitHub issue.
- A skill that explains how to add a step, pipeline, delivery or trigger.
- A README, and the Apache-2.0 licence.

### Changed

- `hull run` and `hull doctor` refuse an `ANTHROPIC_API_KEY` that holds whitespace.
- The model proxy forwards only the `anthropic-version` and `anthropic-beta` headers of the `anthropic-*` ones.
- Repositories hull creates take nothing from a git template directory.

### Fixed

- The next `hull run` removes the scratch folder of a run whose hull process was killed.
- A failing `ps` no longer marks a live run dead.
