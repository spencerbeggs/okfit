---
"@okfit/engine": minor
---

## Features

Part of [#443](https://github.com/spencerbeggs/okfit/issues/443); delivers [#452](https://github.com/spencerbeggs/okfit/issues/452), [#445](https://github.com/spencerbeggs/okfit/issues/445) and [#446](https://github.com/spencerbeggs/okfit/issues/446).

### The bundle set

`resolveBundleSet` turns a project's config into a `BundleSet`: every bundle it declares, discovers or takes from a checkout, each with a `BundleState` of `present`, `not-mounted` or `invalid`. A checkout whose root config cannot be parsed stays present and is reported as one `bundle-config-invalid` finding on the set's `issues`. A checkout is another repository's content, so each of its bundles, that bundle's `okfit.toml` and the checkout's own root `okfit.toml` is resolved by real path and read only when it stays inside the checkout: a bundle directory that is a link out of the checkout, or an `okfit.toml` that is a link out, gives an `invalid` bundle with one `bundle-config-invalid` finding. Nothing beyond the link itself is stat'ed, read, listed, passed to git or written: deciding that a link leaves the checkout consults the link (its `lstat` and real-path resolution) and nothing past it, and the discovery walk refuses any path whose parent leaves the checkout. A `[bundles.<n>]` (or discovered bundle) whose path lies inside a declared checkout is held to the same boundary and to the checkout's access, which it may narrow and never widen. These protections apply to declared checkouts, so a submodule should be declared as one; a bundle named only through `[bundles.<n>]` outside every checkout is the consumer's own and trusted. A root swapped for a link while a command runs is the same exposure a single bundle has always had. A name in a checkout's `bundles` that the checkout's `bundle_set` discovery did not find is `not-mounted`; direct naming applies only to a checkout with no `bundle_set`. The findings of the set itself take their severity from the consumer's own `[lint]`, whether or not it has a `[bundle]`. `selectBundles` narrows a set by name and fails with `UnknownBundleError` for a name that is not declared. `BundleSetConfigError` reports a set that cannot exist (two bundles with one name or one real directory, one bundle inside another whatever its access, or an unusable discovery glob). `describesOwnBundle` says whether a config has a bundle of its own; `BundleSet.own` holds that bundle's entry and `BundleSet.config` the consumer's effective config. `BundleSet.repo` asks git for the origin remote only when a bundle references a repository no present checkout holds. Types: `BundleEntry`, `BundleSet`, `BundleState`, `CheckoutEntry`, `ReferenceRoot`.

### The local config file

`resolveProjectConfig` folds the git-ignored local file (`okfit.local.toml`, `.okfit.local.toml` or `.config/okfit.local.toml`, beside the config that won discovery) over the project config, and lists every loaded file as a `ConfigSourceInfo` with its tier. `localConfigPath` names the local sibling of a config file. `localTrackedFindings` produces the `config-local-tracked` finding. `ensureLocalConfigIgnored`, `LOCAL_CONFIG_IGNORE_PATTERNS` and `LOCAL_CONFIG_IGNORE_COMMENT` append the three names to a `.gitignore`. `BundleSession` reloads when a local file changes.

### Access

`writableOf` says whether a bundle can be written and `assertWritable` fails with the new `BundleReadOnlyError` (exit 64) before any file changes.

### Running over a set

* `runSet` validates every selected bundle by its own config, profile and project root and resolves references between bundles. It loads every present bundle for the reference context, so `--bundle a` still resolves `b:` references. It needs `Git` and runs one `ls-files` unless provenance and untracked checks are skipped. Types: `BundleRun`, `SetRunOptions`, `SetRunResult`; `diagnosticsOf` flattens a result.
* `runSetGraph` builds each bundle's graph plus the edges that cross bundles (`SetGraph`, `SetGraphEdge`, `ConceptRef`, `SetGraphOptions`, `SetGraphResult`).
* `runContextSet` lists a set's bundles for `context` (`ContextBundle`, `ContextSetOptions`, `ContextSetResult`).
* `ConceptQuery` gains set-wide reads (`BundleConcept`, `SetConceptMember`, `SetConceptNeighbor`, `SetNeighbors`).
* `collectSet` gathers per-bundle diagnostics for rendering (`CollectedSet`).
* `RunOptions` takes an optional already-loaded `bundle`, so `run` does not load twice.

### References between bundles

`name:path` links and resources resolve against `[references]` and the set's checkouts. The resolver is exported as `resolveReference`, `referenceValues`, `referenceContextFor`, `loadSet` and `lintReferences` (with `LoadedSet`, `ReferenceContext`, `ReferenceResolution`, `ReferenceValue`). Body links classed `url` as well as `external` are read as references. A reference root counts as mounted only when its real path stays inside its checkout or the project root. A reference root whose `path` names no directory in a repository that is present here (a typo) is `reference-missing`, from `ReferenceRoot.missing`; a root that leaves its repository through a link, and a repository that is not present, stay `reference-not-mounted`. `classifyLink` reports whether a path is a link that stays inside a root, leaves it, or is not a link.

### JSON envelopes

New exports `graphSetEnvelope`, `staleSetEnvelope`, `GraphCrossEdgeEnvelope`, `SyncBundleEnvelope`, `ContextBundleEnvelope`, `JsonBundle` and `JsonConfigSource`. Envelopes gain optional `bundle`, `bundles` and `config_sources` keys, `cross_edges` on graph and `by_bundle` on sync. With one bundle in the run the output is what a single-bundle project always had. In a sync over several bundles the top-level `generated`, `index` and `log` hold the project's own bundle's results when it is in the run, and the "not selected" value when it is not.

## Bug Fixes

* `ContextEnvelope`'s `bundle_root` and `index_path` can now be `null`. This happens only for a config that declares a bundle set with no bundle of its own, where `index_exists` is `false`. A typed consumer must accept `null` for both.
* A file that is not valid UTF-8 (UTF-16 included) is refused by name, with the file left unchanged, by `verify`, `revoke`, the `sync` stamps and reserved-file reads, `mv` and the migration planner. Before, it could be read leniently.
* The migration planner gives three distinct refusal texts for a read it cannot do: a link that stays inside the bundle, a link that leaves it or dangles, and a file that changed under the read.
* A directory whose name starts with `..` is no longer read as a link out of the bundle.
