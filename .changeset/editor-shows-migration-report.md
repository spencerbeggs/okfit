---
"@okfit/lsp": minor
---

## Features

### OKF 0.3 migration report

A bundle that reads as older than OKF 0.3 now shows the migration report as diagnostics, with no setting to turn on and none to turn off; a current bundle never shows it. An existing v0.2 or undeclared bundle therefore shows warnings as soon as it is opened in the editor (a version finding on `index.md` plus one per root-only link), and VS Code's OKF language status item turns to a warning for it, until the bundle declares `okf_version: "0.3"` (#489).

### Quick fixes

* A diagnostic for a fixable finding carries `data.fix`, the fix kind
* Each fixable finding gets a quick fix that runs the new command `okfit.lsp.applyMigrationFix`, which plans the fix over the open buffers and sends one versioned `workspace/applyEdit`. It refuses with the engine's own wording rather than apply a link out of the bundle, a file changed since load, or a version fix while a root-only link remains

### Inlay hints

* The inlay hint for a concept whose `status` is not in the vocabulary sits on the `status` line and says the value is not recognised (#465)

## Bug Fixes

* `okfit.lsp.applyMigrationFix` runs one at a time, so two quick fixes on an unopened file no longer both insert a `/` and produce `//`; the second finds nothing left to fix
* A quick fix on a file that is a symbolic link is refused, with the engine's wording, rather than rewriting the file it points to
* A buffer that starts with a BOM is a concept: diagnostics, hints, hover, navigation, code actions and commands work on it, with ranges in the editor's coordinates and edits that never cover or double the BOM (#532)

## Breaking Changes

An embedder that calls the feature registrars directly must pass the open-document memory, so ranges can be mapped for a BOM buffer. `registerConcepts` is unchanged.

* `registerNavigation`, `registerHover`, `registerInlayHints` and `registerWorkspaceSymbols` take a required `documents` parameter
* `makeRevalidatePublisher` takes a required second parameter, `documents: OpenDocuments`
* `registerCommands` now needs `FileSystem` and `Path` in its environment

```ts
registerHover(transport, registry, documents)
```
