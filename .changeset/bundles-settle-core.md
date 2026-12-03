---
"@okfit/core": minor
---

## Features

* The config schema gains a `[settle]` table with one key, `sign_in_background` (boolean, default `true`). It lets the background monitor make a signed commit when it repairs a pull request for `okfit bundles settle`; set it to `false` and a repair that needs a signature is left for a foreground run.
* `[settle]` is read from your merged config only (user, local and project files). A `[settle]` table inside a mounted knowledge repository's own config is ignored with a `config-misplaced-key` warning, so a knowledge repository cannot turn background signing on.

```toml
[settle]
sign_in_background = false
```
