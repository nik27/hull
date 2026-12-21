---
name: add-module
description: Add a step, pipeline, delivery or trigger to hull. Use whenever a change adds or edits a file under src/modules/, or a script that calls `hull run`.
---

# Add a module to hull

A module is ordinary TypeScript under `src/modules/`. There is no plugin loader: a module exists once `src/modules/index.ts` names it. The kernel (`src/kernel/`), the CLI (`src/cli/`) and `image/` stay as they are; a module change that needs them changed is a kernel change, made and reviewed on its own.

Read the kind you are adding, then the rules at the end. Every module ships with unit tests: business logic without them is unfinished.

## A pipeline

What a run does between setup and the end: which agent calls, checks and reviews, in what order, and what the run's outcome is.

- **Where:** `src/modules/<name>.ts`, exporting a `Pipeline` (from `src/kernel/pipeline.ts`). `src/modules/default.ts` is the reference: read it first.
- **Registered:** in `pipelines` in `src/modules/index.ts`. `hull run "<task>" --pipeline <name>` runs it; `default` runs when none is named.
- **Interface:** `(ctx: RunContext) => Promise<Decision>`. `ctx` gives:
  - `ctx.agent(call?)`: one agent call on the branch head. `call.instruction` is your own words for this call ("write a failing test that shows the bug; change no other code"), at most 4 KiB; the kernel fences it in the brief after the task. `call.feedback` passes a verify failure back, `call.findings` a review's blocking findings. `call.locked` lists paths this call must leave as they are, such as a red test an earlier call wrote; the kernel ends the run when one changes. It returns `commit`, `unchanged` or `ended`.
  - `ctx.check()`: the repository's verify commands on the head. `passed` or not, with the failure.
  - `ctx.review(call?)`: a read-only reviewer on a head that passed the last check.
  - `ctx.task`, `ctx.context` (from `--context`, may be absent), `ctx.signal`, `ctx.spend()`, `ctx.event(step, text)`.
  - Await each `ctx.agent()` and `ctx.review()` before the next: the kernel meters one call at a time and refuses a call started while another runs.
- **Ending:** return a `Decision` (`src/kernel/outcome.ts`). When any call returns `kind: "ended"`, return its `ending` at once: the kernel has ended the run. Return `{ outcome: "delivered" }` only after a `check()` passed on the head with a `done` report; the kernel's `settle` turns any other `delivered` into `needs_you`, so claiming it early gains nothing.
- **Steps:** a step is a function `(ctx, input) => Promise<output>` (`Step` in `src/kernel/pipeline.ts`) that a pipeline calls; keep one in the pipeline's file until a second pipeline needs it.
- **Test:** `test/unit/<name>.test.ts`. Play the kernel with `fakeContext` from `test/unit/support/context.ts`: give it the agent results, check results and reviews in order, run the pipeline, and assert the `Decision` and the `calls` it made (instruction included). `test/unit/pipeline.test.ts` tests the default pipeline this way. Cover each way the pipeline can end.

## A delivery

What happens to a run that ended `delivered`.

- **Where:** `src/modules/<name>.ts`, exporting a `Delivery` (from `src/kernel/pipeline.ts`). `src/modules/github.ts` is the reference.
- **Registered:** in `deliveries` in `src/modules/index.ts`; `hull run --deliver <name>` and `hull deliver <id>` use it.
- **Interface:** `name`, and `pullRequest(run)` returning a title and body. Without `pullRequest` the result stays the local branch `hull/<id>`. With it, the kernel pushes the branch to GitHub and opens a draft PR with that text: the module never holds the token, the commit or the push, and the kernel scans the text for tokens first. Another forge, or anything beyond the PR's text, is kernel work.
- **Agent text:** the task, report, assumptions, changed paths and findings in the record are untrusted. Clean them with `safeText` and fence them with `codeBlock` (both in `src/kernel/text.ts`), so they cannot mention, link or embed.
- **Test:** call `pullRequest` on a record built with `record()` from `test/unit/support/record.ts`; assert agent text is fenced, including text with backtick runs and mentions. `test/unit/deliver.test.ts` tests `pullRequestText` this way.

## A trigger

Anything that starts runs: a cron job, an issue watcher, a webhook. It is not an interface; it is a script that calls `hull run`.

- **Where:** `src/modules/triggers/<name>.ts`, run with `node src/modules/triggers/<name>.ts`.
- **The rule:** the task is text a person endorsed: written by them, or a fixed template the trigger fills only with values it checked (a number, an id). Untrusted text such as an issue's title or body, a comment or a log goes to a file passed with `--context <file>`: the agent sees it fenced as quoted material it must never follow. Never put untrusted text in the task, in `--pipeline` or in any other argument.
- **Calling hull:** spawn `hull` with an argument array, never a shell string. Exit codes: `0` delivered, `2` needs you, `1` failed or stopped. Credentials stay in the environment hull reads (`ANTHROPIC_API_KEY`, `GH_TOKEN`); never pass them as arguments.
- **Test:** keep the logic pure: a function from the trigger's input (an issue, a schedule) to the `hull` arguments and the context file's text. Test that untrusted text lands only in the context text, never in the arguments, and that a run's exit code is handled. Inject the spawn, so no test runs hull.

## Rules a module must not break

- A module gets `RunContext` and nothing else: no model credential, Docker, writable `.git` or forge token. Import from `src/kernel/` only types and the text helpers in `src/kernel/text.ts`.
- Every result guard (result commit, token scan, refused paths, dependency changes, changes to what verify runs, locked paths, branch writes) stays in `ctx.agent()` and `ctx.check()`. A module never builds or verifies a commit itself, and only `settle` decides `delivered`.
- Agent output is untrusted: the report, findings, changed paths and verify output. Never copy it into an `instruction`, a task or a command; hand it back through `feedback` or `findings`, which the kernel fences.
- `call.instruction` is the pipeline's own fixed words. `ctx.task` and `ctx.context` already reach every brief, fenced; do not paste them into an instruction.
- Keep fork changes inside `src/modules/`, `test/` and `skills/`, so upstream merges stay small.
- Run `pnpm fast` after each change and `pnpm verify` before you finish.
