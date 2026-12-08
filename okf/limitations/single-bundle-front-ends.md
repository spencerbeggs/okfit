---
type: Limitation
title: The VS Code extension serves one bundle
description: The VS Code extension shows only the project's own bundle; the language server serves every present bundle of the set, so the extension's explorer and status show nothing of a mounted bundle until its piece of slice 4.
x-okfit-bounds: ../interfaces/okfit-mcp.md
tags:
  - architecture
  - compat
sources:
  - resource: ../../vscode/src
    title: The extension's explorer and status.
generated:
  by: okfit/claude-code
  at: 2026-12-08T17:50:07Z
status: draft
x-okfit-integrity:
  generated:
    body: 530f8dea513ca26f
---

# The VS Code extension serves one bundle

## Condition

The VS Code extension starts `okfit-lsp` and shows its concept explorer and status for
the project's own bundle. The language server itself serves every present bundle of the
set, through one engine per window with a handle per bundle, so a mounted bundle's diagnostics, hover and navigation
reach any editor client ([The language server serves every present bundle, one bundle
per document, chosen by path](../decisions/lsp-one-bundle-per-document.md)). The
extension does not yet list bundles, their access or their state.

## Symptom

In VS Code the diagnostics of a mounted bundle appear in the Problems panel, but the
explorer and status bar show nothing of the bundle set, and a project with no bundle of
its own has an empty explorer.

## Why it is acceptable, and what would fix it

The editor features work; only the extension's own views lag. Showing bundles, access
and state is the last piece of slice 4 of [the multi-bundle
roadmap](../roadmaps/multi-bundle-sets.md), after issue 419. See [A missing mount is
not mounted, never an error](../decisions/missing-mounts.md).
