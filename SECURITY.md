# Security

Hull runs an agent it does not trust, so a way around its seals matters more than any other bug.

## Report a vulnerability

Report it privately through [GitHub's form](https://github.com/nik27/hull/security/advisories/new), not in an issue or a pull request. Include:

- the hull version (`hull --version`), your system, and your Docker Engine version
- what an attacker controls, such as the repository, the task, a `--context` file or the agent's output
- the steps, and what happened

Leave out real keys and tokens. If one leaked, revoke it first.

One person maintains hull, so there is no promised response time. We'll agree with you on when to publish, and the advisory credits you unless you'd rather it didn't.

## Supported versions

Only the latest release gets fixes. Upgrade with `brew upgrade hull`.

## What counts

- A container reaching anything it shouldn't: your machine, another run, or the internet, other than setup's network and the agent's way to the model API.
- An API key in any container but the run's proxy, a subscription token in any but the agent's, or a GitHub token in any at all.
- Any of those in a branch, a pull request, a log or a run's record.
- A run reported `delivered` when verify did not pass on the result, or when the result changed something hull says it refuses.
- Spend past the cap on an API-key run.
- Text an agent wrote, or an issue or log passed with `--context`, making hull or your terminal run something, or getting out of its fence in a pull request.

## What doesn't

These are limits hull documents, not vulnerabilities:

- With `--auth subscription`, the agent holds your token and can call the API with it, with no dollar cap. The [README](README.md#auth) says when to use that mode.
- Setup runs your base commit's own commands with network access.
- Weak tests let a bad change through. Hull checks that your verify commands pass, not that they check enough.
- Merging a result without reading it.

Report a flaw in Docker, or in Claude Code itself, to its maker. If hull makes it worse, tell us too.
