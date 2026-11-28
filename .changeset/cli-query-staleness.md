---
"@okfit/cli": patch
---

## Bug Fixes

* `okfit query get` prints `staleness:` in place of `stale:`, and `okfit query list` marks a malformed `stale_after` with `,malformed-stale_after`, so a malformed value no longer reads as fresh (#464)
* `okfit validate --fix` refuses a fix that would write outside the bundle or over a file that changed since it was planned, and names the files already written when a write fails part-way
