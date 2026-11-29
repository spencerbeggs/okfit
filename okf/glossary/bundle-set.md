---
type: Glossary
title: Bundle set
description: The bundles one okfit config describes, each validated by its own rules; not a workspace.
tags:
  - architecture
sources:
  - resource: ../../packages/engine/src/config/set.ts
    title: BundleSet and resolveBundleSet.
generated:
  by: okfit/claude-code
  at: 2026-11-29T06:10:17Z
status: draft
x-okfit-integrity:
  generated:
    body: daa026a0be195bad
---

# Bundle set

A **bundle set** is the bundles one resolved config describes: the project's own
`[bundle]` bundle if it has one, each `[bundles.<name>]`, each bundle a
`[checkouts.<name>]` takes from a checkout, and each one a `[bundle_set]`
discovery glob finds. The engine's `BundleSet` also carries the declared
checkouts, the loaded config sources and the findings that belong to no bundle.
A repository with one bundle at `okf/` is a bundle set of one.

The word differs from wider usage in what it is not. It is not a **workspace**:
pnpm, VS Code and this repository's [ghost workspace](ghost-workspace.md) already
use that word for a different thing (a member package, an open folder), and a
bundle set is neither. It is also not a knowledge repository: a [knowledge
repository](knowledge-repository.md) is where bundles are kept, a bundle set is
what one config sees, and a set can mix bundles from several repositories.

Commands run over every present bundle of the set by default and over one with
`--bundle <name>` (see [okfit CLI](../interfaces/cli-commands.md)). The choice of
the word is recorded in [The terms are bundle set, checkout, knowledge repository
and reference root](../decisions/bundle-set-terms.md).
