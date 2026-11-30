---
"@okfit/engine": minor
---

## Features

Part of [#443](https://github.com/spencerbeggs/okfit/issues/443); delivers [#447](https://github.com/spencerbeggs/okfit/issues/447).

### The mounts module

`MountPlumbing` is the one service that runs git commands which change a checkout (clone, submodule add and update, fast-forward, cone sparse selection, staging a new pin, `.git/info/exclude`). It takes plain plumbing (`MountSpec`) and knows nothing of bundles or config. `inspectCheckouts`, `mountCheckouts` and `updateCheckouts` map a bundle set's declared checkouts onto it and return a `CheckoutReport` for each; `mountUrl` derives the fetch URL from `url` or `repo`.

* Only a checkout whose `kind` is `submodule` or `clone` is changed. A `path` checkout, or one with no `kind`, is inspected and never written to or fetched.
* `mount` never moves a submodule's pin. `update` fast-forwards and stages the new pin. Nothing commits, pushes, resets, cleans or discards work.
* A checkout okfit cannot vouch for is skipped, never failed: it is dirty, ahead, diverged, on another branch, detached, wired to another remote, mid-operation, unborn, without a followed branch, left with a module directory, or its local git config holds a key outside an allow-list of what git writes for a checkout. A remote that refuses access is `unavailable` on the success channel.
* Everything run inside an existing checkout uses git's untrusted mode, and nothing descends into a mounted repository's own submodules.

### Declaring a checkout

`declareCheckout` is the edit behind `okfit bundles add`: it validates the declaration against the schema and the per-checkout rules over the set it would make, splices a `[checkouts.<name>]` table into the project config or the local file keeping every other byte, and writes atomically under one lock file per project. A project config that holds a `url` with a credential is refused. `BundlesEnvelope` and `bundlesEnvelope` render the result, `ContextCheckoutEnvelope` adds `checkouts` to the context envelope (omitted when none are declared), and `ensureConfigFileIgnored` makes a written local file git-ignored.

### Reserved names

Config resolution refuses `constructor`, `prototype` and `__proto__` as the name of a checkout, bundle, reference, type, tag, field or value, in the project file and the local file (exit 64), instead of letting the merge drop the entry. `RESERVED_CONFIG_NAMES` and `RESERVED_CHECKOUT_NAMES` are exported.
