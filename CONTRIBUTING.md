# Contributing to hull

Bug reports and pull requests are welcome. For anything bigger than a fix, open an issue first, so we can agree on the shape before you write it. Report a vulnerability privately, as [SECURITY.md](SECURITY.md) says, never in an issue. Everyone here follows the [code of conduct](CODE_OF_CONDUCT.md).

Hull is licensed under Apache-2.0, and so is what you contribute.

## Set up

You need Docker and git as in the README's [Requirements](README.md#requirements), and:

- Node 26, version 26.13 or newer (not 27), as the `node` on your PATH. Hull runs from source, so a linked clone runs on this Node wherever you call it.
- pnpm 10 (`npm install -g pnpm@10`; Node 26 no longer ships corepack).

Then install from a clone:

```sh
git clone https://github.com/nik27/hull.git
cd hull
pnpm install
pnpm link --global
```

`pnpm link --global` points `hull` at the clone. If pnpm says it cannot find the global bin directory, run `pnpm setup`, open a new shell, and link again. If you also have hull from Homebrew, the first one on your PATH runs; `command -v hull` says which. `pnpm hull` in the clone always runs the clone.

A copy under `node_modules`, as `npm install -g` makes, will not run: Node does not strip TypeScript types from files under `node_modules`.

`hull doctor` checks the machine. Every line should say `ok`.

## Check your change

```sh
pnpm fast     # lint, types, unit tests
pnpm verify   # fast, plus the Docker integration tests
pnpm live     # two real model calls, a few cents; needs ANTHROPIC_API_KEY
```

Run `pnpm fast` after each change and `pnpm verify` before you open a pull request. Logic needs unit tests, in `test/unit/`. Pull requests go to `develop`, where CI runs `pnpm verify` on Linux.

## Where things go

- **Modules**, in `src/modules/`: pipelines, deliveries and triggers. Read `skills/add-module/SKILL.md` first. It says where each kind goes, how it is registered and what test it needs. You can keep a module in your own fork; staying inside `src/modules/`, `test/` and `skills/` keeps merges from upstream small.
- **The kernel, the CLI and the images**, in `src/kernel/`, `src/cli/` and `image/`: what seals a run and decides its outcome. Keep a change here apart from a module change, and say in the pull request which guarantee it touches.
- **JSON output**: removing, renaming or retyping a field raises the schema number. `docs/integrate.md` is what tools rely on.

`CLAUDE.md` has the rules the code keeps to, for people as much as for agents.

## Releasing

For maintainers. Hull ships through the [Homebrew tap](https://github.com/nik27/homebrew-tap), which installs a tag of this repository.

1. On a release branch, set `version` in `package.json` and add that version's section to [CHANGELOG.md](CHANGELOG.md). Merge it to `develop` by pull request.
2. Tag the merge commit `vX.Y.Z`, push the tag, and publish a GitHub release with the changelog section as its notes. Never move a tag: the formula pins its checksum.
3. Merge `develop` into `main`, so the front page describes the release.
4. In the tap, on a branch, run `bin/bump vX.Y.Z`. It sets the formula's `url` and `sha256`. Open a pull request and merge it once the install jobs pass on macOS and Linux.

A fix to hull's code is a patch release, through the same steps. A fix to the formula alone needs no hull release: add or raise `revision` in the formula, in the tap.

The formula runs hull on Homebrew's current `node`. When that leaves the range in `package.json`, hull refuses to start and the tap's weekly CI fails. The fix is a patch release that supports the new version.
