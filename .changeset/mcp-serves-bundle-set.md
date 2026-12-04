---
"@okfit/mcp": minor
---

## Features

The MCP server now serves the project's whole bundle set, one chosen bundle per call, instead of only the project's own `okf/` bundle.

### Choosing a bundle

* Every tool takes an optional `bundle` argument naming the bundle to answer from. Without it, the server uses the project's own bundle, or the only present bundle when the project has none of its own.
* The new `list_bundles` tool lists the bundles in the set. The new `okf://bundles` resource gives the same list.
* A project with no bundle of its own is now served. A call there names a bundle with `bundle`.
* A selection the set cannot answer comes back as data, not as a failed call. The refusal tag is one of `BundleRequired`, `UnknownBundle`, `BundleNotMounted`, `BundleInvalid`, `NoBundles` or `ConflictingInputs`.

### Whole-set reports

* `validate_bundle` and `stale_report` take `all: true` to report on every bundle in the set. They return the same envelope as the CLI.
* A one-bundle result now also carries a one-entry `bundles` list and `config_sources`, so one result shape covers both cases.
* `concept_neighbors` adds `cross_bundle` for links that leave the chosen bundle.

### Writes

* `apply_migration_fixes` writes the chosen bundle and refuses a read-only one. Its result gains `ok: true` and `bundle`.

### Resources

* Concept resources follow the project's own bundle without a server restart.
* Each resource read resolves its bundle at read time.
