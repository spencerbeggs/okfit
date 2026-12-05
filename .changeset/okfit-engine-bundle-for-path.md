---
"@okfit/engine": minor
---

## Features

* `bundleForPath` chooses the bundle of a set that contains a document's path (matched by its root or its real root, or why none does), and `BundleSession.revalidate` takes the reference context to validate named references with
* The untrusted-text helpers (`plainLine`, `untrustedLine`, `withoutUnsafe`, `cappedLine`, `UNTRUSTED_LINE_CAP`) are exported for every front end, and `refusedCheckoutFinding` builds the one error finding a refused checkout gets, as `runSet` reports it
