---
"@okfit/mcp": patch
---

## Refactoring

* `validate_bundle` runs on the shared engine, one engine per call, as `okfit validate` does. Its report equals the CLI's for the same tree. A config that does not load still fails the call.

## Bug Fixes

* `validate_bundle` with a `bundle` no longer fails on a bundle that declares no references because another present bundle of the set cannot be loaded. The call loads the set only when a bundle it validates declares a reference.
* When the folder's config cannot be read at all, for example permission denied, `validate_bundle` refuses with one line, the config hint and no suggested tool.
* A malformed TOML config's refusal ends the parser message with its code and position, for example `toml parse failed: UnterminatedString at 2:8`.
