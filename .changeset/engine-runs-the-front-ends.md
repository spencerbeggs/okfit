---
"@okfit/engine": minor
---

## Breaking Changes

### `BundleSession` is removed

`BundleSession` and the types that went with it are no longer exported: `BundleSessionOptions`, `BundleSessionServices`, `BundleSessionShape`, `RevalidateOptions`, `RevalidateResult` and `WatchedFilesOutcome`. `RevalidateError` and `RevalidateTier` stay.

**Migration:** build an engine with `makeEngine` and send it events. A buffer that opens, changes or closes is a `DocumentOpened`, `DocumentChanged` or `DocumentClosed` change. A revalidation is a `dispatch` whose `validate` names the bundle roots to run, and the root's `Validated` outcome carries `changed` (the files whose diagnostics moved) and `current` (every file's diagnostics), as `RevalidateResult` did.

## Features

### The engine is public

* `makeEngine` builds an in-memory engine that applies document, config and folder changes to a fact graph and answers queries from committed state. The `Engine`, `EngineOptions` and `EngineFolderServices` types and the event and state types come with it.
* `resolveFolderSet` adds a project folder to an engine and answers its resolved config and bundle set, failing with the folder's own error when it cannot resolve. `openDocuments` hands documents to the engine as open buffers, with the same path checks as `--document`. `runEntries` validates the present bundles of the folder in one event and answers the run `runSet` answers.
* A config file is accepted whole or rejected whole. A folder that has already resolved keeps its set when a config edit does not load, and the rejection is on the engine's record. A folder with no earlier good state fails.
* A `Failed` folder's `site` names the config file for a malformed config, a missing config path and, when a project config file was found, a set that cannot exist.
* The engine releases the sources of folders and bundle roots that nothing reaches any more.

### Validation spans

A bundle's `Validate.run` span is nested under `Engine.bundleStep` and `Engine.dispatch`. A buffer edit emits no span. Individual span names are not a contract and may change between releases.

### Parser position in a malformed config message

The message of `ConfigMalformedError` for a TOML syntax error now ends `toml parse failed: <Code> at <line>:<column>`, for example `toml parse failed: ExpectedTableHeaderClose at 1:8`.
