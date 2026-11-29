---
type: Glossary
title: Knowledge repository
description: A repository of bundles and config only, one directory per bundle, that consumers mount; not a code repository's docs directory.
tags:
  - architecture
sources:
  - resource: ../../packages/engine/src/config/set.ts
    title: A checkout's root config discovers its bundles.
generated:
  by: okfit/claude-code
  at: 2026-11-29T06:10:17Z
status: draft
x-okfit-integrity:
  generated:
    body: b601f9291c3bd5a5
---

# Knowledge repository

A **knowledge repository** holds bundles and config only. Its layout is flat: one
directory at the top level per bundle, each with its own `okfit.toml`, and an
optional root `okfit.toml` with `[bundle_set]` (how to find the bundles) and
`[contribute]` (how to change it). It has no bundle of its own and no code
(see [A knowledge repository is flat](../decisions/knowledge-repository-layout.md)).
Consumers, the code repositories that mount some of its bundles, are what activate it.

It differs from wider usage in being a repository kind okfit has a layout and
rules for, not any repository that contains documentation. A code repository with
an `okf/` directory is not one, and neither is a `docs/` repository. It is also
not a [bundle set](bundle-set.md): a set is what one config describes, and a
knowledge repository is one place a set's bundles may come from.

One knowledge repository may hold many bundles, and a bundle may live in a
repository of its own; both are supported.
