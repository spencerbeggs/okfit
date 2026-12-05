---
"@okfit/lsp": minor
---

## Features

* The language server serves every present bundle of the project's bundle set, not only the project's own: a document is answered by the bundle its path is in, so a mounted bundle gets diagnostics, hover, navigation and symbols, and a config that describes a set with no bundle of its own is served instead of ignored
* Each bundle reports its named-reference lints, and hover and go to definition follow a reference into another bundle. The findings of the set itself, such as a bundle whose `okfit.toml` does not parse, appear on the file they name
* A bundle in a read-only checkout is offered no code action or quick fix, and a command into it fails naming why; text from a mounted bundle is shown as one plain line and escaped in hover
* A mounted checkout whose own git config names a key okfit will not run git under now shows one `bundle-config-invalid` error on that bundle's root `index.md`, and none of the programs the config names run
