---
"@okfit/engine": minor
---

## Features

### Plan verification over the bundle set

`planVerifySet` plans a verify run per bundle. Each bundle is either `Ready`, carrying its identity and its candidates, or `Refused`, carrying a reason, a cleaned one-line message and the exit code that refusal ends with. `failureExitCode` maps a failure to that code. Both are exported from `@okfit/engine`, along with the `VerifySetPlan`, `VerifyBundlePlan`, `VerifyRefusalReason` and `PlanVerifySetOptions` types.

### Several-bundle JSON shapes

* The verify batch envelope gained an optional `bundle` and an optional `refused { reason, message }`. `refusedBatchEnvelope` builds a refused envelope, and `VerifyEnvelopeRefusalReason` types its reason.
* A refused envelope carries no `verified_by` or `verified_at`, and the schema rejects one that carries both a refusal and verifier fields.
* The batch envelope's `exit_code` is now a number.
* `JsonFixes` items in `applied` and `refused` gained an optional `bundle`. `JsonFixes` also gained an optional `by_bundle`, one entry per bundle a `validate --fix` run covered. An entry may carry `failed { message, exit_code, written }` when that bundle's write failed, or `skipped: "read-only"` when the run left a read-only bundle alone. A run over one bundle has neither `by_bundle` nor `bundle` on its items.

## Bug Fixes

* A mount pin counts as "nothing committed" only when git reports an unknown ref. Any other git failure is now reported instead of being read as an empty pin.
* Conflict markers in a checkout are counted with git's own rule, the same one the settle stop hook uses.
* A refusal to write outside the bundle root is detected with the kit's confinement predicate rather than by matching the error's shape.

## Maintenance

* Untrusted text in verify and fix messages is cleaned with whitespace preserved.
