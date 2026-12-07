---
"@okfit/engine": patch
---

## Refactoring

* `BundleSession` now runs on a new in-memory engine that applies document, config and folder changes to the fact graph and answers queries from committed state. Its results, failure types and ordering guarantee are unchanged.
* The `BundleSession.revalidate` span now includes the time a revalidation waits for the one in front of it. Its `Validate.run` span is now nested under `Engine.dispatch` and `Engine.bundleStep` inside `BundleSession.revalidate`; an `open`, `change` or `close` emits no span.
* The engine is internal and is not exported. The CLI, the MCP server and the language server move onto it in a later release.
