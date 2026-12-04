---
"@okfit/cli": minor
---

## Features

### `okfit bundles settle`

```bash
okfit bundles settle [<checkout>...] [--check] [--remote-only] [--drop <topic|'#n'>] [--format json]
```

Follows the pull requests `okfit bundles submit` opened for writable checkouts. It lands a merged one into the checkout, withdraws a closed one (the change is saved as a patch under the checkout's git directory), moves the checkout onto the new base with conflict markers for a real conflict, marks an entry whose required check failed (the checkout is not moved), and asks for auto-merge again when it was dropped. A checkout with nothing in flight makes no network call. The token comes from `GH_TOKEN`, `GITHUB_TOKEN` or `gh auth token`.

* `--check` reads only: nothing is pushed, requested or written.
* `--remote-only` never changes the checkout's files, index, `HEAD` or branches (it is what the plugin's background monitor runs). Work that needs the checkout is reported `needs-foreground`.
* `--drop <topic>` forgets an in-flight entry of exactly one named checkout and leaves its pull request open. For an entry whose topic is not valid, use its position in the record, quoted: `--drop '#2'`. An entry with a local commit has its change saved as a patch first. Repeat `--drop` for more than one entry.
* `--format json` prints a document with schema id `okfit.bundles.settle/1`. Each outcome carries `next`, what to do next: `submit`, `drop`, `settle` or `none`. The human output prints the matching command.

`--check` with `--remote-only`, `--drop` with either, `--drop` without exactly one checkout, and a `--drop` value that is neither a topic nor a `'#<n>'` position are usage errors.

Exit codes: `0` for landed, repaired, requeued, waiting, withdrawn, needs-foreground, dropped, busy or nothing in flight; `1` for a `needs-resolution` entry or a failed step; `64` for a refused request, which wins over `1`; `3` for a config that cannot be read.

A `needs-resolution` entry whose `next` is `submit` is fixed by editing the files it names, removing the conflict markers, and running `okfit bundles submit <checkout> --topic <the same topic> --title "<text>"`, which updates the same pull request. One whose `next` is `drop` (a cap, a commit okfit did not push, an update whose checkout move keeps failing) cannot be fixed by a submit: forget it with `--drop`.

### `okfit bundles submit`

* Lands merged and withdraws closed pull requests of the checkout before it submits, and reports what it did under the submit line and as `settled` in the JSON (landed and withdrawn pull requests, saved patches, edits saved to be checked, conflict markers).
* Prints the new `updated` outcome, for a pull request that settle had marked and submit updated.
* Reports a `held` change with the topic to resolve when it waits behind a `needs-resolution` entry.
* Reports six new refusal codes, each exit `64`: `busy`, `unsettled`, `unresolved-conflict`, `foreign-commit`, `in-merge-queue` and `pull-request-not-open`.

### Locks

`bundles settle` and `bundles submit` now take over a checkout lock whose owning process is gone, instead of reporting the checkout `busy` until the lock ages out. A lock held by a running process is still `busy`.
