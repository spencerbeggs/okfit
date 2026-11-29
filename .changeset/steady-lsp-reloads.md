---
"@okfit/lsp": minor
---

## Features

Part of [#443](https://github.com/spencerbeggs/okfit/issues/443); delivers [#452](https://github.com/spencerbeggs/okfit/issues/452).

* The language server reloads a bundle's session when `okfit.local.toml` (or its two other spellings) changes, the way it does for the project config.
* A config that declares a bundle set and no bundle of its own gets no session. The server logs once that it serves one bundle, and publishes no diagnostics for that folder.

## Bug Fixes

* A migration fix edit is now one minimal range replacement. Identical texts produce an empty edit list, and a surrogate pair or `\r\n` is never split.
* A migration fix whose file cannot be re-read says why, in one of three texts: it links out of the bundle, it is a link to a file inside the bundle, or it changed while it was read.
* A non-UTF-8 file is refused by name rather than read leniently.

## Maintenance

* `@okfit/lsp` now depends on `@effected/files`, which it uses to re-read a file with a confined, strictly decoded read.
