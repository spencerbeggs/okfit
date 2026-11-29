---
"@okfit/core": minor
---

## Features

Part of [#443](https://github.com/spencerbeggs/okfit/issues/443); delivers [#452](https://github.com/spencerbeggs/okfit/issues/452), [#445](https://github.com/spencerbeggs/okfit/issues/445) and [#446](https://github.com/spencerbeggs/okfit/issues/446).

### Config keys for a bundle set

`okfit.toml` accepts new keys, and the config JSON Schema describes them:

* `repo`: this repository as `owner/name` or a git URL; it falls back to the origin remote.
* `[bundle] name`: the bundle's name, defaulting to its directory's base name.
* `[bundle_set] discover`: globs, relative to the project root (for a config at `.config/okfit.toml`, the directory that holds `.config`, not `.config` itself), that find the `okfit.toml` of each bundle a knowledge repository holds.
* `[bundles.<name>]` with `path` and `access`: bundles declared directly.
* `[checkouts.<name>]` with `repo`, `path`, `kind` (`submodule`, `clone` or `path`), `bundles`, `access`, `purpose`, `layout` and `start_here`: repositories present here.
* `[references.<name>]` with `repo` and an optional `path`: what a `name:path` link or resource means.
* `[contribute]` with `flow`, `branch`, `merge`, `signed` and `needs_approval`: how to contribute to a knowledge repository.

Names are lower-case, 2 to 32 characters, and may not be a URL scheme such as `http` or `git`. `access` is `read` or `read-write`; a checkout can narrow what a repository allows and never widen it. A `references.<name>.path` must be a relative directory inside its repository: no leading `/`, no `.` or `..` segment, no backslash.

### Seven lint codes

New codes for the `[lint]` table, with their defaults:

| Code | Level | Meaning |
| :--- | :--- | :--- |
| `reference-not-mounted` (`reference_not_mounted`) | `info` | the repository a name stands for is not present here, so the target is not checked |
| `reference-missing` (`reference_missing`) | `warn` | the root is present and the target is not |
| `reference-undeclared` (`reference_undeclared`) | `warn` | a `name:path` whose name no `[references]` table declares |
| `reference-local-only` (`reference_local_only`) | `info` | a committed bundle references a bundle only the local file declares |
| `config-misplaced-key` (`config_misplaced_key`) | `warn` | a key in the wrong file; it is ignored |
| `config-local-tracked` (`config_local_tracked`) | `warn` | git tracks the local config file |
| `bundle-config-invalid` (`bundle_config_invalid`) | `error` | a mounted bundle's own config, or a checkout's root config, does not decode; or a checkout's bundle (or its config) is a link that leaves the checkout |

### New exports

`Access`, `Reference` (with the `NamedReference` type) and `RepoIdentity` are exported. `LintLevel` and `LintTable` move into their own module and are still exported from the package.

## Bug Fixes

* File offsets for frontmatter now count a leading byte order mark, so a diagnostic range in a file that starts with one lands on the right character.

## Maintenance

* `@effected/git` and `@effected/kit` are new peer dependencies of `@okfit/core`. Install them next to the peers you already have.
