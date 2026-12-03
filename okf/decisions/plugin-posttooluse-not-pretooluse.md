---
type: Decision
title: The validate hook fires PostToolUse, not PreToolUse
description: The Claude Code plugin's validate hook fires on PostToolUse, not the spec's PreToolUse, because the CLI can only validate bytes that already exist on disk.
tags:
  - architecture
generated:
  by: human:spencer
  at: 2026-11-29T06:13:47Z
status: deprecated
superseded_by: /decisions/posttooluse-hook-scope.md
verified:
  - by: human:spencer
    at: 2026-09-07T20:49:08Z
  - by: human:spencer
    at: 2026-10-11T22:01:13Z
  - by: human:spencer
    at: 2026-11-24T17:12:02Z
  - by: human:spencer
    at: 2026-12-03T01:17:02Z
x-okfit-integrity:
  generated:
    body: a9195e70dcc205fd
  verified:
    by: human:spencer
    at: 2026-12-03T01:17:02Z
    content: 94c4cad425c2772a
---

# The validate hook fires PostToolUse, not PreToolUse

## Context

The design spec's plain text describes the plugin's validate hook as firing
on `PreToolUse`, blocking a conformance error before it lands; the shipped
hook fires on `PostToolUse` instead — a documented departure from that text,
not an oversight.

## Decision

`PreToolUse` fires before the file exists on disk, and the CLI has no
content-overlay surface to validate bytes that are not yet written, so
pre-write validation is not buildable without new core surface; the hook
instead runs after the write, calls the whole-bundle `okfit validate
--root <project_root> --format json` once, filters `diagnostics[]` down to the
edited file's bundle-relative path, and blocks (`decision: "block"`) only on
a `core.conformance` hit for that file, warning (`additionalContext`) on a
`core.lint`/`profile`-only hit
(ruling M-20).

## Alternatives rejected

Building a core-level "validate this in-memory text without writing it" API
would let a true `PreToolUse` hook work exactly as the spec's plain text
describes, but no such surface exists in phase 1 and building one was
explicitly out of scope for the plugin's own plan; blocking on any
diagnostic severity rather than only conformance would make the hook reject
a merely-stylistic lint warning the same way it rejects a structurally
broken concept.

## Consequences

Every `Write`/`Edit` this plan's authoring tasks make under `okf/` triggers
a full bundle re-validate after the fact, once the local plugin is loaded
via `pnpm claude`, rather than a block before the write happens; Task V3's
hook smoke test exercises exactly this path against one real concept write,
recording the `emit_block`/`emit_context`/`emit_noop` outcome.

Read-only bundles raise the question again: a write into a bundle whose access is
`read` lands before the hook can say so, so the hook only notes it afterwards.
Stopping such a write needs a `PreToolUse` hook. That enforcement is deferred to a
later slice of [the multi-bundle roadmap](../roadmaps/multi-bundle-sets.md) and
will revisit this choice then; for now the choice stands (see [Access is read or
read-write](bundle-access.md)).
