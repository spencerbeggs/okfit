---
"@okfit/profiles": patch
---

## Bug Fixes

* `RepositoryConfigRefusedError` gives a remediation hint for a refused `include` or `includeIf`: move the include's target outside the work tree, or remove it

## Maintenance

* `RepositoryTrust` and `asConsumerRepository` are `@internal`: only the engine grants repository trust
