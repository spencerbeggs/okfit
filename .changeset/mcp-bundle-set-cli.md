---
"@okfit/cli": patch
---

## Refactoring

* The `graph`, `query`, `stale` and `sync` commands now build their bundle-set output with the engine's shared helpers. Command output is unchanged.

## Bug Fixes

* The `path` of each bundle in the JSON output of `validate`, `stale`, `query`, `sync` and `graph` is relative to the project and joined with forward slashes on Windows, where the shared builder had returned `../C:\proj\okf`
