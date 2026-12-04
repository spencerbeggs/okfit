---
"@okfit/engine": minor
---

## Features

### `settleCheckouts`

New `settleCheckouts` follows the pull requests that `submit` opened for a mounted knowledge repository until each one lands. It takes `SettleOptions` (`names`, `mode`, `signInBackground`, and an optional `drop`) and answers one `SettleReport` per checkout, with one `SettleOutcome` per in-flight entry. `SettleMode` is `foreground` (does everything), `remote-only` (never changes the checkout's files, index, `HEAD` or branches) or `check` (reads only). `signInBackground(set)` reads the `[settle]` setting, and `REASONS` holds the fixed reason texts a front end may print.

For each entry settle:

* lands a merged pull request: the checkout is rebuilt on the new followed branch and returns to it when nothing else is in flight
* withdraws a closed pull request and saves its change as a patch under the checkout's git directory
* rebuilds and force-pushes with a lease over okfit's own branch when only generated files conflict
* moves the checkout onto the new base, with conflict markers in the clashing files, for a real conflict, and marks the entry `needs-resolution`
* marks the entry `needs-resolution` for a failed required check, without moving the checkout
* asks for auto-merge again after a pull request is dequeued

The work is bounded: 3 repairs, 3 auto-merge re-requests, and 10 repair attempts in a row that end without a push. A capped entry is reported and left for a person. A `drop` option forgets an entry by topic, or by `#<n>` position for an entry whose topic is not valid; its pull request is left open. An entry whose update's checkout move keeps failing can still be dropped, and the report names the step that failed.

`settleNext(outcome)` answers what the agent does next, one of `submit`, `drop`, `settle` or `none`, and `REASON_NEXT` gives the word for each reason. `submit` is only for an entry settle marked `needs-resolution`, where a submit of the same topic updates the pull request.

### `submit` follows settle

* `submit` takes a per-checkout lock and runs a foreground settle first. A second run on the same checkout is refused `busy`.
* `submit` no longer drops merged or closed entries silently. Its settle step lands merged pull requests and withdraws closed ones (a closed one's change leaves the checkout for a saved patch), and the outcome's new `settled` field says what it did.
* `submit` refuses while conflict markers that settle wrote remain (`unresolved-conflict`).
* Submitting the topic of an entry that settle marked `needs-resolution` updates that pull request instead of opening another. The new outcome is `Updated`. A submit under any other topic is held behind the marked entry.
* New refusal codes: `busy`, `unsettled`, `unresolved-conflict`, `foreign-commit`, `in-merge-queue` and `pull-request-not-open`.
* The in-flight record is now version 2. A version 1 record still reads, but a released okfit cannot read a version 2 record: do not run an older okfit against a checkout with pull requests in flight.
* `settle` is a reserved checkout name, like `add`, `mount`, `submit` and `update`.

## Bug Fixes

### Security hardening

This changes released behaviour of `submit` and of mount updates, not only the new command.

* Every git call near a checkout now ignores replace refs, grafts and the commit-graph file, so a planted replace ref or forged commit-graph cannot answer for a commit's parents.
* The followed branch is resolved by its full ref to an object id, not by a short name, so a planted tag named like the branch cannot stand in for it.
* A mount fast-forward uses the full ref (`refs/remotes/origin/<branch>`).
