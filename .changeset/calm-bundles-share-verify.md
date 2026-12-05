---
"@okfit/cli": minor
---

## Breaking Changes

### `annotationDir` no longer takes a `Path` argument

`annotationDir`, exported from the package entry, now takes `(cwd, bundleRoot, workspace)`. The trailing `path: Path.Path` argument is gone: the function resolves paths with the kit's `CliPath`. It returns the same value as before for the same inputs.

**Migration:** drop the fourth argument.

```ts
// before
annotationDir(cwd, bundleRoot, workspace, path);
// after
annotationDir(cwd, bundleRoot, workspace);
```

`@okfit/cli` is below 1.0, so this ships in a minor release. The CLI's command line is unaffected.

## Features

### Commands act on every bundle they may write

A command given no target now acts on every present bundle it may act on. `--bundle` narrows it to one.

* `okfit verify` verifies the whole set in one batch, and its picker groups candidates by bundle.
* `okfit stale --verify` re-verifies stale concepts across bundles.
* `okfit validate --fix` and `okfit validate --document` apply fixes and documents across bundles. `--document` picks the bundle that holds the file even when the file does not exist yet.
* `okfit query browse` browses concepts across bundles. A bundle that fails to load is reported and the rest are still browsed.
* `okfit sync --publication` finds the bundle that holds the publication.

A read-only bundle is skipped with one note on stderr. When you name it, or it is the only candidate, the command refuses with exit code 64 before any picker opens. Refusals go to stderr, never stdout.

### Several-bundle JSON

Over several bundles, `verify --format json` prints an array of envelopes, one per bundle, and `validate --fix --format json` fills `fixes.by_bundle`. Output, JSON and exit codes for a single bundle are unchanged.

### Invisible characters in the verify diff preview

The verify drift preview shows invisible, bidirectional and control characters as `<U+XXXX>` markers, so a hidden change in a concept is visible before you confirm it.

## Bug Fixes

* A vertical tab, a form feed or U+0085 in a one-line field now prints as a space instead of passing through.
* Line-break runs in a one-line field collapse before the text is sanitized.
