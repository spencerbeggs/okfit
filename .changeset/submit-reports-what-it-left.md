---
"@okfit/cli": minor
---

## Features

* `okfit bundles submit --json` reports `not_carried` (changed paths outside the bundle roots okfit may write), `checkout_kept_by` with a `remediation` (paths that kept the checkout from moving), `already_on` (the followed branch already holds the checkout's edits) and `overwritten_generated` (generated files whose local content a move replaced)
* The human output names the same paths and says what to discard

## Bug Fixes

* The `Okfit-Consumer` trailer on a submitted commit appears only for a public consumer repository
