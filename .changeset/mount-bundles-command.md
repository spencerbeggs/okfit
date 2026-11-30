---
"@okfit/cli": minor
---

## Features

Part of [#443](https://github.com/spencerbeggs/okfit/issues/443); delivers [#447](https://github.com/spencerbeggs/okfit/issues/447).

### okfit bundles

`okfit bundles` lists the checkouts a project declares and where each stands, and changes nothing; it stays offline unless `--fetch` is given. Three subcommands act on them:

* `okfit bundles mount [name...]` makes managed checkouts present (a submodule add or init, or a clone git ignores). A submodule already there stays at its pinned commit.
* `okfit bundles update [name...]` fast-forwards managed checkouts and stages a submodule's new pin. okfit never commits.
* `okfit bundles add <repo>` declares a checkout (`--name`, `--path`, `--kind`, `--url`, `--branch`, `--bundles`, `--access`, `--purpose`, `--local`, `--no-mount`) and mounts it. It writes the project config, or the git-ignored `okfit.local.toml` with `--local`, under a lock file, and refuses a `--url` that carries a credential for the project config.

Only `kind = "submodule"` or `"clone"` checkouts are managed. A skipped checkout is a note and exits `0`, as does one whose remote refuses access (`unavailable`). Exit `1` is a git failure or a config that cannot be locked or written, `3` an unreadable config, and `64` a usage or config error, including a set that cannot be resolved after a write and a `mount`, `update` or named list that meets a checkout that can never be mounted as declared (an `invalid` row; every other checkout is still processed and every row still prints). `--format json` prints `BundlesEnvelope`, or `BundlesAddEnvelope` for `add`.

### Starting a knowledge repository

* `okfit init --knowledge-repo` scaffolds the root config of a repository that holds several bundles and none of its own.
* `okfit init --add-bundle <name>` adds a bundle to a knowledge repository.
* `init` refuses to start inside an existing project unless the target is its own git repository, in which case it proceeds and says the new config shadows the one above.

### Context

`okfit context` lists the declared checkouts (`checkouts` in JSON; omitted when none are declared).
