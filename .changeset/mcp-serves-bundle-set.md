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

### Results

* `describe_vocabulary`, `list_concepts`, `apply_migration_fixes` and a one-bundle `stale_report` now carry `ok: true`, as `get_concept` and `concept_neighbors` already did. `validate_bundle` and `stale_report` with `all: true` keep the CLI's envelope, which has no `ok`: for those two a refusal is `ok === false` and a report has none.
* The served output schema of `describe_vocabulary`, `list_concepts`, `stale_report` and `apply_migration_fixes` is now a union of the result and the refusal. The schema name of `concept_neighbors`' failure member changes from `ConceptNotFound` to `ConceptNeighborsError`.
* Issue messages, errors and findings that quote a mounted bundle's files are reduced to one plain line of at most 500 characters before they reach an answer; the project's own config and bundle text keeps its lines and length. Text of the set that cannot be attributed to the project is one plain line of at most 2000 characters. Every concept id, path and root an answer carries, and the paths in hints, lose only line breaks, controls, bidi and TAG characters. This includes the exported `toConceptSummary`, whose `id` and `path` are now cleaned. The vocabulary `describe_vocabulary` returns follows the same rules: names are cleaned, and a mounted bundle's descriptions and guidance are flattened; `list_concepts` accepts the cleaned type and tag names.

### Whole-set reports

* `validate_bundle` and `stale_report` take `all: true` to report on every bundle in the set. They return the same envelope as the CLI. `validate_bundle` reports the findings of the set itself, such as a tracked local config file, when no `bundle` is named, as `okfit validate` does.
* A one-bundle result now also carries a one-entry `bundles` list and `config_sources`, so one result shape covers both cases.
* `concept_neighbors` adds `cross_bundle` for links that leave the chosen bundle.

### Writes

* `apply_migration_fixes` writes the chosen bundle and refuses a read-only one through the engine's write guard. Its result gains `ok: true` and `bundle`.

### Resources

* `conceptRegistryLayer` is exported, for assembling the concept resources and the toolkit around one shared registry; `ServerLayer` already does so.
* Two calls that finish together no longer register the same new concept twice.

* Concept resources follow the project's own bundle without a server restart.
* Each resource read resolves its bundle at read time.
