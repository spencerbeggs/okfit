---
type: Limitation
title: A shell write into a bundle of a set with no bundle of its own is not validated
description: When a config describes a bundle set and no bundle of its own, the PostToolUse hook validates a Write or Edit of a file in any present declared bundle, but ignores a Bash write, so a shell write into such a bundle gets no edit-time check.
x-okfit-bounds: ../interfaces/plugin-hooks-contract.md
tags:
  - dx
  - compat
sources:
  - resource: ../../plugin/hooks/post-tool-use/validate.sh
    title: The set branch is a no-op for a shell command.
generated:
  by: okfit/claude-code
  at: 2026-11-29T06:10:17Z
status: draft
x-okfit-integrity:
  generated:
    body: fa6944e550bb16cc
---

# A shell write into a bundle of a set with no bundle of its own is not validated

## Condition

The project's config declares `[bundles]`, `[checkouts]` or `[bundle_set]` and no
`[bundle]`, so `okfit context` reports `bundle_root: null`. An agent writes a
`.md` file in one of the declared bundles with a shell command (`>`, `tee`, `cp`,
`mv`, `sed -i`).

## Symptom

The hook finds no bundle root, resolves the holder only for a `Write` or `Edit`
path, and exits as a no-op for a `Bash` call. The authoring checks it makes in a
single-bundle project for a shell write (a missing `generated.by`, a typeless
`.md`) do not run. The edit is still caught by `okfit validate`, in CI or run by hand; the language
server does not serve a set with no bundle of its own.

## Why it is acceptable, and what would fix it

A shell command has no single target the hook can map to a bundle without the
write-target scan it runs only under a bundle root. The fix is to run the scan
against each present declared bundle's root. See [Agent plugin hooks
contract](../interfaces/plugin-hooks-contract.md) and [A missing mount is not
mounted, never an error](../decisions/missing-mounts.md).
