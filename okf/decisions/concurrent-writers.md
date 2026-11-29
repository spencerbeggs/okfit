---
type: Decision
title: Agents submit per task and generated files are regenerated, not merged
description: Concurrent writers to a knowledge repository are handled by regenerating index.md and log.md rather than merging them, and by agents submitting per task through the flow the knowledge repository declares in [contribute]. [contribute] is parsed and not yet acted on, and the submit and settle commands are designed, not built.
tags:
  - architecture
  - dx
sources:
  - resource: ../../packages/core/src/OkfitConfig.ts
    title: "The contribute table: flow, branch, merge, signed, needs_approval."
  - resource: ../../packages/engine/src/sync/run.ts
    title: sync regenerates indexes and logs per bundle.
  - resource: https://github.com/spencerbeggs/okfit/issues/444
    title: The design questions this Decision answers.
generated:
  by: okfit/claude-code
  at: 2026-11-29T06:10:17Z
status: draft
x-okfit-integrity:
  generated:
    body: fa08ce04cb0d4c3c
---

# Agents submit per task and generated files are regenerated, not merged

## Context

Several agents and people may write to one knowledge repository at once, under
rules that vary by repository: no push to `main`, squash only, a merge queue, signed
commits, approvals for some paths. Two branches that each ran `sync` conflict in
`index.md` and `log.md`.

## Decision

- **Generated files are regenerated, not merged.** `index.md` and `log.md` are
  derived by `okfit sync` and are deterministic, so a conflict confined to them
  is resolved by rebasing and running `sync` again, with no agent involved. That
  is the answer to concurrent writers.
- **Agents submit per task**, at the point the finalize sweep runs today, through
  the flow the knowledge repository declares in its root config under
  `[contribute]`: `flow` (`pull-request` or `push`), `branch` (a pattern with
  `{topic}`), `merge` (`auto-squash`, `squash` or `none`), `signed` and
  `needs_approval` (globs of paths that need a human). The write flow is not
  hard-wired to one repository's rules.
- **Designed, not built.** `[contribute]` is **parsed and not acted on** in slice
  1. The two idempotent commands the design names, `okfit bundles submit`
  (branch, sync, commit, push, open the pull request, request the merge the repository names, refuse up front when signing is not set up or a path needs approval)
  and `okfit bundles settle` (the tracker: return the checkout to `main` once
  merged, re-run `sync` and re-queue for a generated-file conflict, hand a real
  conflict to the agent, say so when waiting on approval), do not exist. They are
  slice 3 in [the multi-bundle roadmap](../roadmaps/multi-bundle-sets.md).
- While a pull request is in flight the checkout stays on its topic branch so the
  agent keeps seeing its own change, and nothing rebases or pushes a queued
  branch. The code repository's pin moves only on a deliberate bump.

## Alternatives rejected

Merging `index.md` and `log.md` by hand or with a merge driver would hide real
conflicts and reimplement what `sync` computes. One flow hard-wired for every
knowledge repository would not fit a repository that allows a direct push.
Submitting per edit rather than per task would open a pull request for every file.

## Consequences

Until slice 3 a person submits a change to a mounted knowledge repository by hand.
The `[contribute]` keys are checked at decode and published in the JSON Schema, so
a config written for the future flow already validates.
