---
type: Limitation
title: okfit mv does not rewrite references held by other bundles
description: okfit mv rewrites the links and path fields of the bundle that holds the moved concept, and a destination in another bundle is refused; a reference name:path or a relative sibling link in another bundle that points at the old path is left as it was and surfaces as a missing reference afterwards.
x-okfit-bounds: ../interfaces/cli-commands.md
tags:
  - dx
sources:
  - resource: ../../packages/engine/src/move/references.ts
    title: The rewrite enumerates one bundle's own fields and links.
  - resource: ../../packages/cli/src/commands/mv.ts
    title: mv resolves the holding bundle and keeps the move inside it.
generated:
  by: okfit/claude-code
  at: 2026-11-29T06:10:17Z
status: draft
x-okfit-integrity:
  generated:
    body: 304a6fb576c94195
---

# okfit mv does not rewrite references held by other bundles

## Condition

A concept in one bundle is moved with `okfit mv` while another bundle refers to it,
by a named reference (`kit:decisions/old.md`) or by a relative link between sibling
bundles of one knowledge repository.

## Symptom

`mv` rewrites every reference inside the bundle that holds the concept and
re-records nothing elsewhere. The other bundle still points at the old path, and
`okfit validate` then reports `reference-missing` for the named form. A sibling
link is an external link to the bundle that holds it, so nothing is reported: it
silently stops being an edge in `okfit graph`.
A destination written as a path that lies in another bundle is refused with exit
`64`, since a move stays inside the bundle that holds the concept, and a read-only
bundle is refused too.

## Why it is acceptable, and what would fix it

The other bundle may be read-only, may not be mounted, and is edited under its own
rules, so rewriting it from here would break the access promise. A fix would plan
the edits in each mounted, writable bundle that references the concept and report
the rest. Until then, move the concept, run `okfit validate`, and fix the reported
references by hand.
