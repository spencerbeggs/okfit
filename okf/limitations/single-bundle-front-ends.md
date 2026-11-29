---
type: Limitation
title: The MCP server, the language server and the VS Code extension serve one bundle
description: The MCP server, the language server and the VS Code extension serve only the project's own bundle; a config that describes a bundle set with no bundle of its own makes the first two refuse to serve, and a mounted bundle gets no editor diagnostics or MCP tools until slice 4.
x-okfit-bounds: ../interfaces/okfit-mcp.md
tags:
  - architecture
  - compat
sources:
  - resource: ../../packages/mcp/src/internal/toolContext.ts
    title: The MCP refusal.
  - resource: ../../packages/lsp/src/session/registry.ts
    title: The language server's one session per bundle root and its refusal.
  - resource: ../../packages/engine/src/config/set.ts
    title: describesOwnBundle.
generated:
  by: okfit/claude-code
  at: 2026-11-29T07:00:19Z
status: draft
x-okfit-integrity:
  generated:
    body: 15fe7f3a6b8f0b86
---

# The MCP server, the language server and the VS Code extension serve one bundle

## Condition

`okfit-mcp`, `okfit-lsp` and the VS Code extension resolve the project's config
and serve the bundle the config's `[bundle]` table names (default `okf/`). They
load a config that has `[bundles]`, `[checkouts]`, `[references]` and
`[bundle_set]` without failing, and ignore those tables.

When the config describes a set and has no `[bundle]` table (a knowledge
repository's root config is the usual case), there is no bundle for them to
serve. The MCP server refuses every tool call, with a message that says the server
serves one bundle and to use the CLI. The language server logs the same reason
once for the folder and publishes no diagnostics. A mounted bundle of a project
that does have its own bundle is not served either.

## Symptom

An agent that uses the MCP tools sees only the project's own bundle, and a
refusal in a knowledge repository. An editor shows no diagnostics for a file in a
mounted bundle. The language server and the VS Code client do reload when the
local config file changes.

## Why it is acceptable, and what would fix it

The CLI acts on every bundle of the set, and the plugin's `PostToolUse` hook
validates an edited file in any present bundle through it, a mounted one beside the project's own bundle included. Serving several bundles
needs MCP tools that take a bundle and a language server that holds a session per
bundle, which is slice 4 of [the multi-bundle
roadmap](../roadmaps/multi-bundle-sets.md). See [A missing mount is not mounted,
never an error](../decisions/missing-mounts.md).
