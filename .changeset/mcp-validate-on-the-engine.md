---
"@okfit/mcp": patch
---

## Refactoring

* `validate_bundle` runs on the shared engine, one engine per call, as `okfit validate` does. Its report is the same as before and equals the CLI's for the same tree. A config that does not load still fails the call.

## Bug Fixes

* When the folder's config cannot be read at all, for example permission denied, `validate_bundle` refuses with one line, the config hint and no suggested tool.
