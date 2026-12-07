---
"@okfit/core": patch
---

## Bug Fixes

* The span around reading a config file no longer records the file's path as an attribute.

## Refactoring

* The spans around confined reads are renamed to `Module.operation`: `okfit/ConfinedRead/readConfinedBytes` is now `ConfinedRead.readConfinedBytes`, and `readConfinedString` likewise. Individual span names are not a contract and may change between releases.
