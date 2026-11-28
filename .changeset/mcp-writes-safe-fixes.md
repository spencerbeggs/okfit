---
"@okfit/mcp": minor
---

## Breaking Changes

The server is no longer read-only as a whole. Until now every tool only read the bundle, and a client or permission allowlist may have relied on that. The server instructions now say that every tool but `apply_migration_fixes` is read-only. A client that auto-approves the server's tools on the strength of "read-only" should review the new tool first.

## Features

### `apply_migration_fixes`

A new tool that plans and, unless `dry_run` is set, writes the two safe OKF 0.3 fixes (declaring `okf_version` and rewriting root-only links), for an agent without a shell (#489).

* `dry_run` defaults to `false`; run it with `dry_run: true` first to see the plan
* A fix the engine declines, such as a file that is a symbolic link, links out of the bundle or changed since the plan, comes back as data in `refused`, not as a failure
* Nothing is written through a link, even one that stays in the bundle; the fix is made on the file the link points to
* A failed call's message ends with a period, so the remediation that follows reads as its own sentence
* It never writes `generated.at`, `verified`, `x-okfit-integrity.verified` or the config, and writes only inside the bundle
* Each write is confined to the bundle root (`AtomicFile.write` with `confineTo`), so a link at the file or at a directory below the root is refused, checked again before the temp file opens and just before the rename. A link swapped in between that last check and the rename call can still redirect the rename, because the file system names files by path (effected#1452)
* Calls run one at a time

### `validate_bundle`

* Takes an optional `target` (`"0.3"`) that adds the migration findings to its report
