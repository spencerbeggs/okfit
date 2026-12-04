---
type: Limitation
title: The language server and the VS Code extension serve one bundle
description: The language server and the VS Code extension serve only the project's own bundle; a config that describes a bundle set with no bundle of its own gets no language-server session, and a mounted bundle gets no editor diagnostics until slice 4's language server piece.
x-okfit-bounds: ../interfaces/okfit-mcp.md
tags:
  - architecture
  - compat
sources:
  - resource: ../../packages/lsp/src/session/registry.ts
    title: The language server's one session per bundle root and its refusal.
  - resource: ../../packages/engine/src/config/set.ts
    title: describesOwnBundle.
generated:
  by: okfit/claude-code
  at: 2026-12-04T18:25:28Z
status: draft
x-okfit-integrity:
  generated:
    body: 4376a6131d689b06
---

# The language server and the VS Code extension serve one bundle

## Condition

`okfit-lsp` and the VS Code extension resolve the project's config and serve the
bundle the config's `[bundle]` table names (default `okf/`). They load a config that
has `[bundles]`, `[checkouts]`, `[references]` and `[bundle_set]` without failing, and
ignore those tables.

When the config describes a set and has no `[bundle]` table (a knowledge
repository's root config is the usual case), there is no bundle for them to serve.
The language server logs that reason once for the folder and publishes no
diagnostics. A mounted bundle of a project that does have its own bundle is not served
either. The MCP server is not bound by this: it serves every bundle of the set, one per
call ([The MCP server serves the bundle set one bundle per
call](../decisions/mcp-one-bundle-per-call.md)).

## Symptom

An editor shows no diagnostics for a file in a mounted bundle, and none at all in a
knowledge repository. The language server and the VS Code client do reload when the
local config file changes.

## Why it is acceptable, and what would fix it

The CLI acts on every bundle of the set, the MCP tools take a bundle, and the plugin's
`PostToolUse` hook validates an edited file in any present bundle through the CLI, a
mounted one beside the project's own bundle included. Serving several bundles needs a
language server that holds a session per bundle, which is the next piece of slice 4 of
[the multi-bundle roadmap](../roadmaps/multi-bundle-sets.md), and a VS Code extension
that follows it after issue 419. See [A missing mount is not mounted, never an
error](../decisions/missing-mounts.md).
