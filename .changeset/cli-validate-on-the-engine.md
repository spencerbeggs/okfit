---
"@okfit/cli": patch
---

## Refactoring

* `okfit validate` runs on the shared engine: one engine per run, with the project folder resolved once. `--document` hands the documents to that engine as open buffers, and the re-run after `--fix` validates again on it. Output, JSON and exit codes are unchanged.

## Bug Fixes

* The message of a malformed TOML config ends with the parser's code and position, for example `malformed config <path>: toml parse failed: ExpectedTableHeaderClose at 1:8`, on stderr and in the JSON error envelope. The exit code is still `3`.
