---
"@okfit/engine": minor
---

## Features

* `okfit bundles submit` carries only files under the bundle roots okfit may write, and reports the rest as not carried
* A submit never overwrites a local file when it moves the checkout: it checks every written path and its parents against the filesystem, and leaves the checkout as it is when a move would destroy something
* The result names the paths involved: `notCarried`, `keptBy`, `alreadyOn` and `overwrittenGenerated`

## Bug Fixes

* The `Okfit-Consumer` trailer is written only when the consumer repository is public, so a private repository's name never lands in another repository's history
