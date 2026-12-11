---
"@okfit/profiles": minor
---

## Features

* `Provenance.bodyCheck` is the recorded-digest tier of `generated-at-drift` as a check: memoized, one document at a time, needing `Digest` and no git.
* `Provenance.gitCheck` is the git-history tier as a check: opaque, over the whole bundle, with no refresh policy, so it runs on every full event.
* `Provenance.lint` runs the same two checks in sequence, so callers outside the engine get the same findings. It now returns tier-1 findings before tier-2 ones. Rendered and JSON output, which sort by file, are unchanged.

## Bug Fixes

* Outside a git repository, tier-1 (recorded-digest) `generated-at-drift` findings are now reported. Before, the lint returned nothing at the first concept that needed git and dropped the tier-1 findings it had already collected.
