---
type: Limitation
title: Some commands act on one bundle and need --bundle when several are present
description: "stale --verify, batch verify (--all or --type), the interactive picker and sync --publication write or attest one bundle at a time, so with several present bundles they refuse to guess and ask for --bundle with exit 64."
x-okfit-bounds: ../interfaces/cli-commands.md
tags:
  - dx
  - architecture
sources:
  - resource: ../../packages/cli/src/internal/bundle-set.ts
    title: soleBundle and holdingBundle.
  - resource: ../../packages/cli/src/commands/stale.ts
    title: stale --verify asks for one bundle.
  - resource: ../../packages/cli/src/commands/verify.ts
    title: Batch verify asks for one bundle.
  - resource: ../../packages/cli/src/commands/sync.ts
    title: sync --publication asks for one bundle.
generated:
  by: okfit/claude-code
  at: 2026-11-29T06:10:17Z
status: draft
x-okfit-integrity:
  generated:
    body: 4e80c2f3164b7c3c
---

# Some commands act on one bundle and need --bundle when several are present

## Condition

A project has more than one present bundle and the user runs `okfit stale --verify`,
`okfit verify --all` or `--type`, the interactive `verify` picker, or `okfit sync
--publication`. The same applies to `validate --fix` and `--document`.

## Symptom

The command exits `64` with a usage error such as `stale --verify acts on one
bundle; name it with --bundle (<bundle names>)`. With `--bundle <name>` it runs.
`verify <id>` and `mv <from>` do not need the flag: they find the bundle that
holds the id or the path, and name the bundles when an id is held by several.

## Why it is acceptable, and what would fix it

Verification is a human trust act taken one bundle at a time, and a picker over
several bundles is new interface. Plain `stale` and `validate` run over every
present bundle. A multi-bundle picker is slice 4 of [the multi-bundle
roadmap](../roadmaps/multi-bundle-sets.md). See [okfit CLI](../interfaces/cli-commands.md).
