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

* `okfit verify` verifies every bundle it may write, each in turn, and its picker groups candidates by bundle. Its confirm step lists each bundle it will write; on a short terminal that list scrolls (`u`/`d`) and yes is unavailable until its last line has been shown.
* `okfit stale --verify` re-verifies stale concepts across bundles.
* `okfit validate --fix` and `okfit validate --document` apply fixes and documents across bundles. `--document` picks the bundle that holds the file even when the file does not exist yet.
* `okfit query browse` browses concepts across bundles. A bundle that fails to load is reported and the rest are still browsed.
* `okfit sync --publication` finds the bundle that holds the publication.

A read-only bundle is skipped with one note on stderr. When you name it, or it is the only candidate, the command refuses with exit code 64 before any picker opens. In text output, refusals go to stderr, never stdout; with `--format json` a refused bundle is an envelope on stdout.

With `verify --type <Type>` over several bundles, a bundle whose config does not declare the type is skipped with `note: skipped bundle "<name>": type "<Type>" is not declared` on stderr (it has no JSON envelope), and the others are verified. It is exit code 64 only when no bundle declares the type; one bundle, or `--bundle`, keeps the one-bundle message and exit code.

### Several-bundle JSON

Over several bundles, `verify --format json` prints an array of envelopes, one per bundle, and `validate --fix --format json` fills `fixes.by_bundle`. A bundle whose write failed carries a refused envelope with reason `failed`, and one that could not be loaded carries reason `unreadable`. Output, JSON and exit codes for a single bundle are unchanged, with one intended change: a lone read-only bundle is refused before the picker opens, still exit code 64.

### Invisible characters in the verify diff preview

The verify drift preview shows invisible, bidirectional and control characters as `<U+XXXX>` markers, so a hidden change in a concept is visible before you confirm it. Escape sequences (`<U+001B>[31m`) and non-ASCII look-alike spaces (`<U+00A0>`) are shown as markers too.

## Bug Fixes

* A vertical tab, a form feed or U+0085 in a one-line field now prints as a space instead of passing through.
* Line-break runs in a one-line field collapse before the text is sanitized.
* Every branch of the failure report cleans the text it prints, a multi-line message line by line, so an escape sequence, a bidi override or a TAG character in a bundle's text never reaches the terminal. Untrusted text in verify and fix messages is cleaned with whitespace preserved.
* `verify` over a project with one bundle to act on and another that is not mounted prints what it did before: no not-mounted line, and a non-interactive bare `verify` is the usage error alone.
* `validate --fix` takes the several-bundle form by the bundles the run acts on, so a bundle that did not load is a `failed` entry in `fixes.by_bundle` instead of the run becoming a one-bundle run.
* `query browse` draws a neighbour in a bundle it does not browse dim, since Enter does nothing there.
