# Hull

Hull runs a coding agent on a task in a repository, sealed in containers, and hands back a verified branch or pull request. The kernel is `src/kernel/`, the CLI `src/cli/`, the agent and proxy images `image/`. Forks add their own modules under `src/modules/`.

## Adding a module

Before adding or changing a step, pipeline, delivery or trigger, read `skills/add-module/SKILL.md` and follow it. It says where each kind goes, the interface, where it is registered, and the test it needs.

## Pipelines and modules

- Every result guard (result commit, token scan, refused paths, deps, branch writes) stays in `ctx.agent()`/`ctx.check()`; a module never builds or verifies a commit itself, and only `settle` decides `delivered`.
- A module gets `RunContext` only: no model credential, Docker socket, writable `.git` or forge token. Pushing is a kernel helper that reads the token from the host environment.
- The agent's output is untrusted: its report, findings, changed paths, `.git` and the verify output it causes. A module never copies it into a task, an instruction or a command.
- A pipeline's `instruction` is its own fixed words; the task and `--context` already reach every brief, fenced.
- Keep fork changes in `src/modules/`, `test/` and `skills/`; changes to `src/kernel/`, `src/cli/` or `image/` are kernel work.

## Triggers

A trigger passes only task text a person endorsed. Untrusted text, such as an issue body, a comment or a log, goes in through `hull run --context <file>`, fenced as quoted material the agent must not follow, never as the task or another argument.

## Kernel rules

- The kernel measures: it runs verify itself on a clean copy of the result. An agent saying it is done never ends a run.
- No API key in a step container: the key reaches only the proxy, over stdin. A subscription token enters the agent's container only in the opt-in subscription mode, and never reaches setup or verify.
- Spend is capped at the proxy, not by the agent's estimate.
- Code over configuration: a pipeline is a TypeScript function. The only repo config is `.hull.json`.
- Every `--json` output goes through `jsonLine` in `src/cli/json.ts`; never write `JSON.stringify` straight to stdout.

## Commands

- `pnpm fast`: lint, types and unit tests. Run it after each change.
- `pnpm verify`: `pnpm fast` and the integration tests, which need Docker. Run it before you finish.
- Business logic ships with unit tests under `test/unit/`.
