---
"@okfit/core": minor
---

## Features

Part of [#443](https://github.com/spencerbeggs/okfit/issues/443); delivers [#447](https://github.com/spencerbeggs/okfit/issues/447).

### Fetch URL and branch for a checkout

`[checkouts.<name>]` accepts two new optional keys, and the config JSON Schema describes them:

* `url`: where to fetch the repository from when that is not the https URL derived from `repo`: an ssh or scp address, a mirror, GitHub Enterprise, a local path or a `file://` URL. `repo` stays the identity references resolve against.
* `branch`: the branch the checkout follows; the default is the remote's default branch.

The schema stays at version 1.0, and both keys are optional.

### Refusals

* `url` is refused when it is empty, starts with `-` (git would read it as an option) or uses the `ext::` or `fd::` transports, which run a command.
* `branch` must be a name git accepts for a branch, so `HEAD` and names with control characters or a leading `-` are refused.
* `constructor`, `prototype` and `__proto__` cannot key an entry of `checkouts`, `bundles`, `references`, `types`, `tags`, a type's `fields` or a field's `values`, because the merge of a project file and its local file would silently drop them.
