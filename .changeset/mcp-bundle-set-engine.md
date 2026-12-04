---
"@okfit/engine": minor
---

## Features

* `chooseBundle` and the `BundleChoice` type pick one bundle from a bundle set, and report why a selection cannot be answered
* `setEnvelope`, `describeBundle` and `setLevelFindings` build the bundle-set result envelope that `okfit validate` and `okfit stale` print. `describeBundle` and `collectSet` take the platform's `Path` service so a bundle's path is right on Windows too
* `staleSetReport` reports stale concepts across a bundle set, and takes the `Path` service as `path`
* `plainLine` and `stripHidden` reduce text to one visible line by removing control sequences and invisible characters
