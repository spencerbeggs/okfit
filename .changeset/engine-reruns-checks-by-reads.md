---
"@okfit/engine": minor
---

## Features

### Edits reparse one file

The engine now keeps each bundle's documents as sources and facts: one source per file's text and one for the walk. An edit reparses only the edited file, and the bundle is assembled from the parsed files instead of being loaded again.

### Checks rerun by what they read

A check runner reruns a check only when what it read changed. A memoized check runs again when the revision of a fact it read moved, or the severity of one of its codes. A reparse that gives an equal link graph does not rerun `broken-links`. `broken-links` and the two halves of `generated-at-drift` (the recorded-digest tier and the git tier) now run as checks. The report is unchanged: results are merged into the lint in the order the coarse step produced them.

### Refresh policies for checks that do I/O

* An opaque check, one that reads the file system or git, never runs on an `edit` event (a keystroke) and keeps its last result through it.
* On a `full` event (open, save, watched files, every CLI and MCP call) it runs when a refresh request asks, when it has no result, and otherwise as its refresh policy says: a `maxAge` or a `check` function. A check with no policy runs on every full event.
* The git provenance tier therefore no longer runs on a keystroke. Its last result is kept, but hidden in a file being edited until that file is saved, so a finding never sits at a range read from older text.
* `EngineEvent` takes a `refresh` field that runs every opaque check again for that one event.

### A failed check is one diagnostic

A check whose run fails, by a typed failure or a defect, is stored as one diagnostic that names the check. It uses the first of the check's codes that is not `off`, at that code's configured severity, and the other checks still report. A diagnostic whose code the check did not declare is dropped and replaced by the same kind of failure.

### Telemetry

Each check run is a `Check.run` span carrying the check's id, scope and whether a refresh asked for it. It carries no project paths.

## Bug Fixes

* A git failure in the provenance check no longer fails the bundle. It is reported as a `generated-at-drift` finding under that code's configured severity, in `okfit validate`, the language server and the MCP server. A refusal of the repository's git config is still a trust refusal that fails the call.
* Outside a git repository, tier-1 `generated-at-drift` findings are now reported. See the `@okfit/profiles` entry.
