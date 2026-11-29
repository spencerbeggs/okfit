---
type: Decision
title: A refused link is classified by the file's whole real path
description: When a write is refused because a link stands at the file or below the root, okfit words the refusal from where the file's whole real path lands (classifyLink), not from where the first refusing link leads, because a link to a directory inside the bundle can hold a nested link that leaves it.
tags:
  - architecture
  - security
sources:
  - resource: ../../packages/engine/src/confinement.ts
    title: classifyLink and LinkClassification.
  - resource: ../../packages/engine/src/migrate/fix.ts
    title: The migration planner's three refusal texts, worded from the classification.
  - resource: ../../packages/lsp/src/features/commands.ts
    title: The language server's re-read refusal texts.
generated:
  by: okfit/claude-code
  at: 2026-11-29T16:33:22Z
status: draft
x-okfit-integrity:
  generated:
    body: c33bcd64f7fd2601
---

# A refused link is classified by the file's whole real path

## Context

A write confined to a bundle root is refused when a link stands at the file or at
a directory below the root (`AtomicFile.checkConfined` decides whether). The
refusal has to tell the user what kind of link it was: a link that stays inside
the bundle (an alias), one that leaves it, or none any more because the file
changed under the read. Classifying by where the first refusing link leads gets
the nested case wrong: a link to a directory inside the bundle that itself holds
a link out refuses at the first link, whose target is inside, while the file
really leaves the bundle.

## Decision

`classifyLink(root, file)` asks the kit whether a write is confined, and when it
is refused classifies by **the file's full real path** (`AtomicFile.checkReadable` with
`links: "resolve"`: its `resolved`, else `wouldResolve`, links resolved at every level):

- **Confined**: no link at the file or below the root, so the write is not
  refused (the file may have changed since, or vanished).
- **Inside**: a link refuses the write and the file's full real location stays
  under the root; the classification carries that root-relative location so the
  refusal can say where the link leads.
- **Outside**: a link refuses the write and the full real location leaves the
  root, or cannot be resolved (a dangling link, a loop, a permission failure).
  Containment that cannot be proved is a link out.

The migration planner words three distinct refusals from it: an in-bundle link
(the alias text, not escaped), a link out or a dangling one (links-out, escaped),
and no link now (the file changed while it was read, try again, not escaped). The
language server's re-read gives the same three texts.

## Alternatives rejected

Classifying by the first refusing entry's target, as the planner first did, calls
the nested case an alias and would write through it. Collapsing the three
refusals into one text would lose the one the user can fix by trying again.

## Consequences

A directory whose name merely starts with `..` is no longer read as a link out.
The language server's refusal still decides containment with `classifyLink`
rather than the refusal's own target. A race between the check and the rename
remains, because the file system names files by path (see [The MCP server writes
through one tool, and only the two safe migration
fixes](mcp-writes-only-safe-fixes.md)).
