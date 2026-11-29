---
"@okfit/mcp": patch
---

## Features

Part of [#443](https://github.com/spencerbeggs/okfit/issues/443); delivers [#445](https://github.com/spencerbeggs/okfit/issues/445).

* The server refuses a config that declares a bundle set with no bundle of its own, with a message that says to run it inside a bundle's own project or to use the okfit CLI. It serves one bundle.
* The server places its `[bundle]` bundle by the engine's checkout boundary rule first: a `[bundle] path` that goes through a link stored in a declared checkout that leaves it is refused by every tool and resource, and `apply_migration_fixes` refuses to write a bundle a `read` checkout contains (a dry run still plans).

## Bug Fixes

* `apply_migration_fixes` failure text ends its reason with a single period before the hint, with no doubled punctuation.
