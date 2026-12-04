---
"@okfit/engine": minor
---

## Features

* `chooseBundle` and the `BundleChoice` type pick one bundle from a bundle set, and report why a selection cannot be answered
* `setEnvelope`, `describeBundle` and `setLevelFindings` build the bundle-set result envelope that `okfit validate` and `okfit stale` print
* `staleSetReport` reports stale concepts across a bundle set
* `plainLine` and `stripHidden` reduce text to one visible line by removing control sequences and invisible characters
