---
"@okfit/core": minor
---

## Features

### The check contract

A check is now declared in `@okfit/core` as data plus an Effect: its `id`, the `codes` it may emit, its report `source`, `scope` (`document`, `bundle` or `set`), `status`, the facts it `reads` and a `kind`. `Check.make` builds one and throws, as a programming error, on a check with no code, a namespaced code, a memoized check that declares `refresh`, or a bundle- or set-scope check that reads a document-scope fact.

* `memoized` checks run again only when a fact they read changed. `Check.make` types a memoized check's requirements down to `Digest`, so one that requires `FileSystem` or `Git` does not compile.
* `opaque` checks read what the engine cannot see (the file system, git) and follow an optional `RefreshPolicy`: a `maxAge`, or a pure `check` over the facts it lists that answers a boolean, `Check.refresh(reason)` or `Check.reuse(reason)`.
* `Facts` names the facts a check can read: `Facts.Document` (one file's parse), `Facts.LinkTargets` and `Facts.Bundle`.
* The types `Check`, `CheckDeclaration`, `AnyCheck`, `CheckInput`, `CheckReads`, `CheckScope`, `CheckStatus`, `ReadValues`, `RefreshPolicy` and `RefreshAnswer` are exported.
* `CoreChecks.brokenLinks` is the first core check: `broken-links` as a memoized, per-document check.

```ts
import { Check, Facts } from "@okfit/core";
import { Effect } from "effect";

const noop = Check.make({
	id: "broken-links",
	codes: ["broken-links"],
	source: "core.lint",
	scope: "document",
	status: "implemented",
	kind: "memoized",
	reads: { document: Facts.Document },
	run: () => Effect.succeed([]),
});
```

### A loader that can be driven in pieces

`Bundle.load` is now the composition of four steps that are each exported: `Bundle.read` (walk the bundle and read every Markdown file, parsing nothing), `Bundle.readFile` (read one file), `Bundle.parseFile` (parse one file's text, purely) and `Bundle.assemble` (build the `LoadedBundle` from a read and the parsed files). A caller that holds parsed files can reparse one and assemble again instead of loading the whole bundle. The result of `Bundle.load` is unchanged. The new `BundleRead`, `BundleReadEntry` and `ParsedFile` types describe the pieces.

### Per-document links

* `Graph.documentEdges(concept, targets)` returns the edges of one document, each with the kind of its target node, so a dangling link is `kind: "missing"`. They match the edges `Graph.fromBundle` holds for that document.
* `Graph.linkTargets(bundle)` returns what every document's links resolve against: the walked files, the concept ids, the root fallback and each concept's heading slugs.
* `LinkTargets.equals(a, b)` is true when no link in any document could resolve or anchor differently, whatever else changed. A prose edit leaves two values equal.

### Skipping lint rules

`ValidateOptions.skip` takes a set of lint codes whose rules do not run. Load-time diagnostics are unaffected.
