---
type: Decision
title: A bundle is a path, and a mount is how it gets there
description: okfit's engine reads a bundle at a path and does not care how the files arrived; a git submodule is the mount okfit will create, an ignored clone serves a private bundle in a public repository, a plain directory works, and a copied snapshot is rejected. Slice 1 reads paths only and fetches nothing.
tags:
  - architecture
sources:
  - resource: ../../packages/engine/src/config/set.ts
    title: resolveBundleSet reads each checkout and bundle as a directory; nothing in it fetches or creates one.
  - resource: ../../packages/core/src/OkfitConfig.ts
    title: "The checkouts table: kind accepts submodule, clone or path and is not acted on."
  - resource: https://github.com/spencerbeggs/okfit/issues/444
    title: The design questions this Decision answers.
generated:
  by: okfit/claude-code
  at: 2026-11-29T06:10:17Z
status: draft
x-okfit-integrity:
  generated:
    body: 0b95f8cc05f17973
---

# A bundle is a path, and a mount is how it gets there

## Context

okfit assumed one bundle, committed beside the code. The epic wants a bundle
to live in another repository: for cost (every pull request carries the
knowledge), visibility (a public project cannot keep planning knowledge out
of its repository), and sharing (related repositories each keep a copy). Three
ways to get a bundle into a repository were on the table: a git submodule,
a clone that git ignores, and a copied snapshot.

## Decision

The engine's model is a **bundle at a path**. How the files got there is not
the engine's business, so every way of placing a directory works:

- **A git submodule** is the mount okfit will create by default: plain git
  that people, agents, GitHub and Renovate understand, a full repository at the
  mount so branch, commit and pull request work from inside it, and a pin that
  gives CI a reproducible read.
- **An ignored clone** is the mount for a private bundle in a public
  repository. It leaves no pin and no `.gitmodules` entry naming the private
  repository. It is declared only in the local config file (see [The local
  config file is a project-tier overlay](local-config-file.md)).
- **A plain directory or a hand-made checkout** works because it is also a
  bundle at a path.

A **copied snapshot** (subtree, vendoring) is rejected.

Slice 1 reads paths only and fetches nothing. A `[checkouts.<name>]` table
states where a repository is and what kind of mount it is; `kind` (`submodule`,
`clone` or `path`, default `path`) is accepted and not acted on. A checkout
another tool owns, such as a vendored `.repos/` directory, is used as found.
Reading git (the `origin` remote of the project root, whether the local config
file is tracked) is allowed; the network is not touched. Creating and updating
mounts (`okfit bundles`, sparse selection, fast-forward pulls) is slice 2 in
[the multi-bundle roadmap](../roadmaps/multi-bundle-sets.md).

## Alternatives rejected

A copied snapshot puts knowledge back into the code repository's history,
which is what the epic removes: it brings back the cost, the visibility and the
duplication. An ignored clone as the only mount leaves no pin, so CI cannot
reproduce a read, and other tools cannot see the clone. A submodule as the only
mount cannot serve a private bundle in a public repository, because a public
`.gitmodules` names the private repository. Making okfit own all fetch logic
before the model was proved was deferred, not rejected: the path model works
with any mount, so the mounting code can arrive later without changing it.

## Consequences

A repository with the bundles absent still validates: an absent mount is a
note, never an error (see [A missing mount is not mounted, never an
error](missing-mounts.md)). Until slice 2 a person or a script creates the
submodule or the clone. A submodule's pin drifts when someone writes to the
mount; the code repository's pin moves only on a deliberate bump.
