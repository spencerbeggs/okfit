---
"@okfit/lsp": minor
---

## Breaking Changes

### The registry's session API is the window engine's

The server now runs one engine per editor window, and the exported registry is bookkeeping over it. Code that embeds the registry changes as follows.

* `SessionHandle.session` is a `RootSession` (new, exported with `RootOutcome`) in place of `BundleSessionShape`. `SessionHandle.references` is gone: ask `registry.referenceContext(handle)` for what a handle's named references resolve against.
* `SessionRegistryShape.rebuild` and `check` are removed, and `refreshFolder` takes no `force` option. `refreshFolder` and `SessionLookup` report `changed` handles where they reported `rebuilt` ones.
* `SessionRegistryOptions.onRebuilt` is now `onEntryChanged`. `onConfigAccepted` is new, and `onResolve` receives the window's config rejections as a third argument. `SetResolution`'s `Failed` case carries a `range` (an `Option`).
* `SessionRegistryShape` gains `configChanged` and `refreshRoot`.
* `DiagnosticsFeature` loses `resyncFolder` and `adopt`, `PublisherLinks` loses `resync`, and `DiagnosticsPublisher.publishSet` takes the rejections as a third argument.

**Migration:** a handle whose root's entry changed is now replaced in place and announced to `onEntryChanged`; nothing is disposed. `onDispose` runs only when a root stops being served.

## Features

### A config edit that does not load keeps the last good config

When a config file changes to text that does not load, the server no longer clears diagnostics. The last good config keeps serving every document, and the rejection is one diagnostic on the config file: `config-invalid` for a project or local config, `bundle-config-invalid` for a mounted bundle's own config. Fixing the file clears it. A new local config file that does not load, in a folder that already resolved, is shown the same way and the folder keeps its set. A folder that never had a good config shows one `config-invalid` on its config file and serves no bundle.

* `okfit/bundleChanged` reports `revalidated` for a config change. It reports `dropped` only when a root stops being served.
* When two workspace folders share one config file and an edit is usable by one folder and not the other, the folder that can use the new text serves from it while the file is still recorded as rejected.
* A config edit that loads and changes a bundle's entry replaces the root's handle and runs a full revalidate. Open buffers are kept.
