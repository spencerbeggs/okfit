---
"@okfit/engine": patch
---

## Bug Fixes

- A relative `.gitmodules` URL is now resolved against the same base git uses: the current branch's remote, else the only remote when exactly one is configured, else `origin`. Before, a project whose single remote was not named `origin` compared a mounted submodule against the wrong address.

## Refactoring

- The project's operation in progress, its unstaged paths, a checkout's origin as written and the submodule URL base are read through `@effected/git` members, replacing okfit's own marker-file reading and relative URL resolver.
