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
  at: 2026-11-30T02:54:54Z
status: draft
x-okfit-integrity:
  generated:
    body: 57b5bb383f58ca8d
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
  superproject URL) differs is skipped `url-mismatch`. `ext::` and `fd::` URLs are
  refused in config.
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
