---
"@okfit/cli": minor
---

## Features

Part of [#443](https://github.com/spencerbeggs/okfit/issues/443); delivers [#452](https://github.com/spencerbeggs/okfit/issues/452), [#445](https://github.com/spencerbeggs/okfit/issues/445) and [#446](https://github.com/spencerbeggs/okfit/issues/446).

### Bundle sets

A config can now describe several bundles (see the new `bundle_set`, `bundles`, `checkouts` and `references` keys in `@okfit/core`). `validate`, `lint`, `graph`, `context`, `query`, `stale`, `sync`, `verify` and `mv` run over every present bundle, each by its own config and profile, and print each under a `bundle <name> (<path>)` heading. A bundle that is not mounted prints `bundle <name> (<path>): not mounted` and never changes the exit code. With one bundle the output is what a single-bundle project always printed.

* `--bundle <name>` runs a command on one bundle.
* `--no-local` ignores the git-ignored local config file, so the result is what CI sees. Every config-reading command takes both flags.
* `--verbose` prints each loaded config file with its tier on stderr (`config <tier> <path>`). `verify`, `mv` and `stale` take it now, like the other config-reading commands.
* `graph` adds the edges that cross bundles, as comments in Mermaid and DOT output.
* `query get` and `query neighbors` find the bundle that holds an id or path.
* `sync` skips a read-only bundle with a stderr note and does not fail the run. An `invalid` bundle (its config does not parse, or its path or config goes through a link stored in a declared checkout that leaves it) is named on stderr with its finding, and `sync` exits with the code that finding gives; `--format json` carries that code in `exit_code`.
* One rule holds every checkout: a symbolic link that physically lives inside a declared checkout may not lead outside that checkout, and a symbolic link that lives anywhere else belongs to the consumer and is followed. It applies whichever table names the path and however it is spelled, the project's own `[bundle]` included, and, relative to the project root in use, okfit's writers (`sync`, `verify`, `mv`, `validate --fix`, `init`) never write into a bundle a `read` checkout contains, whoever names it. The boundary and access are judged from the project root okfit runs against: a `--root`, `--config` or working directory inside a checkout makes that directory the project. A read-only refusal names the checkouts whose access made it read-only.
* `init` places every path it would stat or write by the same rule: one that goes through a checkout's link out, or a bundle directory inside a `read` checkout, is refused with exit 64 and nothing is written.
* The set's own findings (a checkout whose root config does not parse or cannot be read, a discovery pattern that does not compile, a nested checkout whose path leaves its outer one) are printed by every command that runs over the set, under a `project` heading, and carried in its JSON as `diagnostics` with no `bundle`; `sync` and `stale` exit by their severity, as `validate` does, and `graph`, `query list` and `context` keep their exit code. `context` reports an invalid own bundle with no `bundle_root`, `index_path` or index.
* `init` fails on a config or local file it cannot read exactly as `validate` does, before writing anything.
* A checkout whose directory is the project root or contains it is refused with exit 64. A directory a checkout makes unreadable makes only that bundle or checkout `invalid`; the command goes on.
* `stale`, `graph`, `query list` and `context` with `--bundle` naming an `invalid` bundle print its finding and exit with the code its severity gives, as `validate` and `sync` do. A named bundle that is only not mounted keeps exit 0.
* `context` lists the declared bundles with their `description` and `purpose`.
* `init` adds the local config files to `.gitignore` and prints `Created .gitignore ...` or `Updated .gitignore ...`. It warns on stderr and goes on when the file is a link, a directory or cannot be written.

### Local config file

`okfit.local.toml` (or `.okfit.local.toml`, `.config/okfit.local.toml`) beside the winning project config is folded over it, so a private bundle can be declared without committing its name or path. A local file that cannot be read is exit 3; one that does not decode is a config error. `config-local-tracked` warns when git tracks it.

### JSON output

Envelopes gain optional `bundles` (`name`, `path`, `access`, `state`, `declared_in`, `concepts`, `okf_version`, `profile`) and `config_sources` (`path`, `tier`) keys, and each diagnostic gains `bundle`. `stale` items and `query` concepts and neighbours carry `bundle`, `graph` adds `cross_edges` and `sync` adds `by_bundle`. With several bundles `root` is the project root and `okf_version` is `null`. `sync`'s top-level `generated`, `index` and `log` describe the project's own bundle when it is in the run.

### Exit 64

The usage-error exit (64) now also covers: an unknown `--bundle` (the message lists the declared bundles); a write (`sync` naming it, `verify`, `mv`, `validate --fix`) that names a read-only bundle or a file in one, refused before anything changes; a bundle set that cannot exist, naming the clashing declarations (two bundles with one name or directory, or one bundle inside another); `--bundle` disagreeing with a target that lies in another bundle; and a command that acts on one bundle (`validate --fix`, `--document`, `stale --verify`, batch `verify`, the interactive picker, `query browse`, `sync --publication`) when several are present and `--bundle` was not given.

## Bug Fixes

* `okfit context --format json`: `bundle_root` and `index_path` can now be `null`, with `index_exists` `false` and `profile`, `profile_requested` and `trust` `null`. This is only so for a config that declares a bundle set with no bundle of its own; the text output then says so and lists the bundles. A typed consumer of the envelope must accept `null`.
* A file that is not valid UTF-8 prints `error: <path> is not valid UTF-8, so it was not read as text and was not changed` and exits 3.
