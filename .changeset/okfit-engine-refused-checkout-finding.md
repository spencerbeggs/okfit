---
"@okfit/engine": patch
---

## Bug Fixes

* A mounted checkout whose own git config names a key okfit will not run git under no longer fails the whole set run. `runSet` reports every other bundle and gives the refused bundle one `bundle-config-invalid` finding that names it and the refused keys, so `okfit validate` and the MCP `validate_bundle` with `all: true` agree
