---
type: Decision
title: Git inside a mounted checkout runs untrusted and acts only on a config it can vouch for
description: "Every git command okfit runs inside an existing checkout uses the kit's untrusted mode, and a checkout whose local git config holds any key outside an allow-list of what git writes for a clone, submodule or sparse checkout is skipped as local-config; the origin must equal the configured URL, nothing recurses into nested submodules and ext:: and fd:: URLs are refused."
tags:
  - security
  - architecture
sources:
  - resource: ../../packages/engine/src/mounts/plumbing.ts
    title: The untrusted mode, the allow-list (localConfig), the origin check and the no-recursion fetch.
  - resource: ../../packages/engine/src/mounts/run.ts
    title: How a checkout the boundary resolver refused gets no git command at all.
generated:
  by: okfit/claude-code
  at: 2026-12-01T00:25:20Z
status: stable
x-okfit-integrity:
  generated:
    body: 0715ebb64a28f3cf
  verified:
    by: human:spencer
    at: 2026-11-30T20:02:35Z
    content: a3e04e72ab10b35b
verified:
  - by: human:spencer
    at: 2026-11-30T20:02:35Z
---

# Git inside a mounted checkout runs untrusted and acts only on a config it can vouch for

## Context

A mounted checkout is another repository's content, and its `.git/config` can
name programs (`core.fsmonitor`, filters, `credential.helper`, `core.gitProxy`,
`core.alternateRefsCommand`) or redirect a fetch (`url.<base>.insteadOf`,
a proxy, a TLS weakener). `okfit bundles update` runs git in it, so a checkout
someone planted could run code or send credentials elsewhere. Slice 1 met the
same shape with symbolic links, where a per-route check leaked repeatedly until
one resolver replaced them.

## Decision

- **Untrusted mode everywhere inside a checkout.** Every read and write okfit runs
  in an existing checkout uses `@effected/git`'s untrusted mode, with
  `reuse: "scope"` so its discovery is read once per scope. It turns off
  hooks, fsmonitor and `ext::` transports and neutralises filters and proxies. A
  fresh clone or submodule add runs before the checkout exists and does not need
  it. okfit also runs the consumer's own read-only git under it, because a cloned
  repository's config is as untrusted as a mounted one.
- **No superproject command descends into a checkout.** `git status`, `git diff` of the work tree and
  anything else that walks gitlinks run the nested repositories' own programs (`core.fsmonitor`, a
  `post-index-change` hook), including a checkout this run skipped, and it happens in the consumer's
  repository, outside the mode. okfit runs none of them. It reads the project's operation with the kit's
  `operationInProgress`, which reads git's state markers (`MERGE_HEAD`, `rebase-merge`, `CHERRY_PICK_HEAD` and the like)
  and never runs `status`, its branch with
  `rev-parse`, a gitlink's state with `git submodule status` and `.gitmodules`, config with `git config`,
  and stages a pin with `git add` run with hooks and fsmonitor switched off for that call. `okfit sync`'s
  read of the project's unstaged files (its pre-commit run) passes the kit's `ignoreSubmodules: "all"`, so the diff never walks into a
  mounted checkout; a gitlink path is not a concept file, so the answer is the same.
- **An allow-list, not a deny-list.** Before any write or fetch okfit reads the
  checkout's local- and worktree-scope git config. It may hold only keys git
  itself writes for a clone, submodule or sparse checkout, plus identity and
  line-ending keys that run nothing. Any other key skips the checkout as
  `local-config`, naming the keys; so does an allowed key whose value names a
  program (`submodule.<n>.update` starting with `!`) or an `ext::` or `fd::` URL.
  A hand-configured checkout (for example `git lfs install --local`) is skipped
  and updated by hand.
- **The remote is the declared one.** The fetch names the configured URL, never
  `origin`, and a checkout whose `origin` (or a submodule's `.gitmodules` or
  superproject URL) differs is skipped `url-mismatch`. The origin is compared as
  written in the checkout's config, not as git rewrites it, so the user's own
  global `url.<base>.insteadOf` (the ssh or token route) never reads as a different
  remote; a rewrite stored in the checkout's own config is refused by the
  allow-list. A relative `.gitmodules` URL (`../sub.git`) is resolved as git does,
  against the project's default remote as written. `ext::` and `fd::` URLs are
  refused in config.
- **A repository okfit did not initialise is left alone.** A repository at the
  path of a registered submodule that git reports not initialised (somebody cloned
  one by hand) is skipped `not-initialized`, in `mount` and `update`: initialising
  would run `checkout <pin>` there with that repository's own config. A repository at a path the project does
  not register as a submodule at all is never adopted either (`submodule add` would stage a gitlink at whatever
  it has checked out), also `not-initialized`. A submodule
  `update`, and a `mount` of a missing submodule, also skips as `in-progress`, before anything is fetched, when the
  project's own repository is mid-merge, rebase, cherry-pick, revert or bisect (a multi-commit cherry-pick or revert paused between commits included) or the gitlink is
  in conflict: the new pin would land in the user's operation.
- **No descent.** okfit passes no recursion to fetch or submodule update, so it
  never runs a mounted repository's own nested submodules, and a nested
  submodule's changes never make the checkout look dirty. A leftover
  `.git/modules/<name>` is skipped, never initialised over.

## Alternatives rejected

A deny-list of dangerous keys leaked three review rounds in a row (a
`credential.helper`, `core.alternateRefsCommand`, TLS options, a recursing fetch):
each fix named the vector found last and left the next. An allow-list fails closed
for any key git adds later. Trusting a checkout okfit cloned itself was rejected
because the checkout is writable by the user and by other tools after the clone.

## Consequences

A hand-tuned checkout is skipped rather than updated; the list grows by review.
The mode costs extra spawns per read, which `reuse: "scope"` cut from about
24 to 10 for an inspect of a clone. It is not a sandbox: a program in the user's
own git config still runs.
Related: [mount pins](mount-pins.md), [managed
checkouts](managed-checkouts.md).
