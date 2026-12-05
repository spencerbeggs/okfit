---
"@okfit/engine": patch
---

## Bug Fixes

* A mounted checkout whose own git config names a key okfit will not run git under no longer fails the whole set run. `runSet` reports every other bundle and gives the refused bundle one `bundle-config-invalid` finding that names it and the refused keys, so `okfit validate` exits 1 (it used to exit 3) and the MCP `validate_bundle` with `all: true` reports instead of failing. The finding is always an error: setting `bundle-config-invalid` to `warn` or `off` does not turn it down
