# Hull

## Pipelines and modules

- Every result guard (result commit, token scan, refused paths, deps, branch writes) stays in `ctx.agent()`/`ctx.check()`; a module never builds or verifies a commit itself, and only `settle` decides `delivered`.
