---
"@okfit/mcp": patch
---

## Bug Fixes

* `list_concepts` filters by a declared type or tag name that matches the request exactly before one that only cleans to it, so two declared names that clean to the same text no longer hide the second
