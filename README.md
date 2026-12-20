<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/wordmark-dark.svg">
    <img src="assets/wordmark.svg" alt="Hull" width="300">
  </picture>
</h1>

Hull runs Claude Code on one task in your repository, sealed in containers, and hands back a branch that your own tests passed on. It never touches your working tree: the result is a local branch `hull/<id>`, or a draft pull request if you ask for one.

**A pass is only as good as your tests.** Hull runs your verify commands itself, on a clean copy of the result, and an agent saying it is done never ends a run. If your tests check little, a green run proves little.

## What it seals

- The agent works in a container on a sealed Docker network. Its only way out is a proxy that forwards model calls to the Anthropic API. No DNS, no internet, no route to your machine.
- Your API key never enters a container. It goes to the proxy over stdin, and the proxy enforces the run's spend cap.
- Setup (installing dependencies) runs once, on your base commit, before the agent starts. Verify runs with no network, in a fresh checkout of the result.
- Hull builds the result commit itself. It refuses changes to CI workflows, `CLAUDE.md`, `.claude/`, `.hull.json` and similar paths, stops when the agent changes dependency manifests or lockfiles, or what verify runs (`package.json` scripts, test and lint config, shared test setup such as `conftest.py`, a script your verify commands name), and scans everything it stores for your key and tokens.
- A reviewer agent reads the passing result. Blocking findings get one fix round, and verify runs again.

## Requirements

- Docker Engine 28 or later, with buildx (Docker Desktop on macOS works).
- git 2.48 or later.
- Node 26, version 26.13 or newer (not 27), as the `node` on your PATH. Hull runs from source, so this is the Node it runs on wherever you call it, not only inside the clone.
- pnpm 10 (`npm install -g pnpm@10`; Node 26 no longer ships corepack).
- An Anthropic API key, or a Claude subscription (see [Auth](#auth)).

## Install

Hull is not on npm. Install it from a clone:

```sh
git clone https://github.com/nik27/hull.git
cd hull
pnpm install
pnpm link --global
```

If pnpm says it cannot find the global bin directory, run `pnpm setup`, open a new shell, and link again. `pnpm link --global` points `hull` at the clone. A copy under `node_modules`, as `npm install -g` makes, will not run: Node does not strip TypeScript types from files under `node_modules`.

Check the machine from anywhere:

```sh
hull doctor
```

Every line should say `ok`.

## Quickstart

1. In the repository you want changed, commit a `.hull.json` that says how to install and how to test:

   ```json
   {
     "setup": ["npm ci"],
     "verify": ["npm test"]
   }
   ```

   - `verify` is required: a run that cannot fail proves nothing. Each command must pass.
   - `setup` runs with network on your base commit, before the agent.
   - `image` is the base image, pinned by digest (`name@sha256:…`). Without it hull uses a Node 26 Debian image; pick one with your toolchain, such as a uv image for Python.
   - `refused` adds path globs the agent may not change. Hull follows the files your verify commands and their `package.json` scripts name, not what those files load in turn; list those here.

2. Run a task:

   ```sh
   export ANTHROPIC_API_KEY=sk-ant-…
   hull run "add a --json flag to the export command, with a test"
   ```

   Hull runs on the committed `HEAD` of the current directory (`--repo` and `--ref` pick others). It prints each step and ends with the outcome and the branch.

3. Look at the result:

   ```sh
   hull show <id>
   git log -p main..hull/<id>
   ```

   Merge it, cherry-pick it or delete it like any branch.

`hull ls` lists runs. `hull show <id> --follow` watches a running one, and `hull stop <id>` stops it (Ctrl-C does too). `hull stats` counts what your runs did, overall, by pipeline and by model: how often they delivered, why the others ended, median and p90 cost and duration, calls per run and how often a review that produced a result blocked. `--since <YYYY-MM-DD>` counts from that day. Cost counts only API-key runs, as the proxy metered them. Runs are kept in `~/.hull/runs/`, or under `HULL_HOME` if you set it.

## Outcomes and limits

| Outcome               | Exit code | Meaning                                                                                                                                                                                                 |
| --------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `delivered`           | 0         | Verify passed on the result, the agent reported done, and the review found nothing blocking, or its fix round passed.                                                                                   |
| `needs_you`           | 2         | A branch may exist, but something needs your eyes: verify stayed red, a refused path, a change to dependencies or to what verify runs, blocking review findings, the spend cap. `hull show` says which. |
| `failed` or `stopped` | 1         | Setup failed, the agent crashed or timed out, or you stopped the run.                                                                                                                                   |

Each run has a $5 spend cap (api-key mode), a 60-minute wall, and 200 agent turns per call. `--model` picks the model (`claude-sonnet-5-5` by default) and `--effort` its effort level.

## Auth

**API key (the default).** Set `ANTHROPIC_API_KEY`. API use falls under Anthropic's Commercial Terms, and this mode always works. The key reaches only the run's proxy and is never stored.

**Subscription (opt-in).** `hull run --auth subscription` uses `CLAUDE_CODE_OAUTH_TOKEN`, made with `claude setup-token`. Read this first:

- Subscriptions fall under the Consumer Terms, and plan limits assume ordinary, individual use. Use this mode only for personal, local runs with your own token.
- The token goes to the unmodified Claude Code binary inside the agent's container, through a tunnel to `api.anthropic.com:443`. The tunnel cannot see inside TLS, so the agent could call the API itself with your token, server-side tools included. Use it only on code and tasks you trust.
- There is no dollar cap, only the wall and turn limits. Hull scans everything it writes for the token and refuses a result that holds it.

Either way, hull fetches Claude Code from npm when it builds the agent image on your machine and checks its digest. It never publishes an image containing Claude Code, and each user brings their own key or token. This is a summary, not legal advice; read Anthropic's terms.

## Pull requests

```sh
GH_TOKEN=$(gh auth token) hull run "fix the off-by-one in pagination" --deliver github
```

A `delivered` run is pushed to `hull/<id>` on the repository's GitHub `origin` and opened as a draft pull request against `--base` (the remote's default branch otherwise). The token is read from `GH_TOKEN` or `GITHUB_TOKEN` and sent as a header, never in a URL or an argument. A fine-grained token for that one repository needs Contents and Pull requests read and write, and should not have Workflows. A delivery error is kept on the run; `hull deliver <id>` tries again and is safe to repeat.

## Pipelines and modules

`--pipeline <name>` picks what a run does between setup and the end. `default` is agent, verify with up to three retries, then review. `bugfix` writes a failing test first, then the fix.

`--context <file>` hands the agent quoted material, such as an issue body or a log. The agent sees it fenced as text to weigh and never to follow. Put untrusted text there, never in the task. `src/modules/triggers/issue.ts` uses it to start a bug fix from a GitHub issue.

To add your own pipeline, delivery or trigger in a fork, read `skills/add-module/SKILL.md`.

## Connecting your tools

To build a dashboard, a bot or a plugin on hull, read `docs/integrate.md`: which commands to use, how to check the schema, and how to handle the text an agent wrote. `skills/integrate/SKILL.md` gives an AI the same rules, and `examples/` has a run follower in TypeScript, jq and Python.

## JSON output

For tools built on hull, such as a dashboard or an editor plugin:

- `hull ls --json` prints one JSON array of runs, newest first.
- `hull show <id> --json` prints one run with its events.
- `hull run … --json` prints the run as NDJSON on stdout, one object per line: `started` first, then `event`, `call` (an agent or review call ended) and `spend` (the running total, API-key runs only), and `end` last, with the whole run. Everything meant for a person goes to stderr. A run refused before it starts prints nothing on stdout and exits 1. Exit codes are the same as without `--json`.
- `hull show <id> --follow --json` prints the same stream for a run already going, replaying what has passed.
- `hull stats --json` prints one object: `all`, then `pipelines` and `models`, each with the same counts. Runs still going and records hull could not read are counted apart (`running`, `unreadable`). A share, median or average with no runs to count is `null`, not zero.

Rules for a consumer:

- **Check `schema`.** Every object carries `"schema": 1`. The number goes up when a field is removed, renamed or retyped. Adding a field doesn't raise it. Stop with a clear error on a number you don't know. There is no fallback to an older format.
- **Unstable before 1.0.** The output may change in any 0.x release.
- **Read the commands, not `~/.hull/runs`.** The files on disk can change in any release.
- **Treat `untrusted` as data.** It holds what the task, the agent, the commands and GitHub wrote. Escape it before rendering it, and fence it before passing it to a model. Never run it or follow it. Fields outside it are hull's own, or settings you gave it, or a pull request's URL and base branch as GitHub returned them.
- **Money is in dollars, time in ISO-8601 or milliseconds.** A subscription run has `spentUsd: null`. A call's `estimatedUsd` comes from the agent's own stream and is not metered.

## Develop

```sh
pnpm fast     # lint, types, unit tests
pnpm verify   # fast, plus the Docker integration tests
pnpm live     # two real model calls, a few cents; needs ANTHROPIC_API_KEY
```

## Licence

Apache-2.0. See [LICENSE](LICENSE).
