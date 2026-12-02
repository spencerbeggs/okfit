---
type: Limitation
title: The access guard does not read a write target built from an expansion
description: A shell write whose target holds a variable or command substitution ($PWD/…, $d/…, $(…)) is not read by the PreToolUse access guard, so a write into a read-only checkout or bundle through one is allowed.
x-okfit-bounds: ../interfaces/plugin-hooks-contract.md
tags:
  - dx
sources:
  - resource: ../../plugin/src/guard/targets.ts
    title: A word with an expansion has no literal text, so it contributes no target.
generated:
  by: okfit/claude-code
  at: 2026-12-02T18:19:44Z
status: draft
x-okfit-integrity:
  generated:
    body: f6fe864c0629be02
---

# The access guard does not read a write target built from an expansion

## Condition

An agent writes or deletes under a read-only checkout or bundle with a shell
command whose target holds an expansion: `echo x > "$PWD/okf/ro/a.md"`,
`d=okf/ro; rm "$d/a.md"`, or `rm "$(pwd)/okf/ro/a.md"`.

## Symptom

The guard reads only literal words, and a glob by what it could match. A word
built from a variable or a command substitution has no literal text, so it is
not a target, and the call is allowed. The write lands. A parse with
diagnostics falls back to judging the literal text before the expansion, which
catches some of these, not all.

## Why it is acceptable, and what would fix it

The value of `$PWD`, `$d` or `$(…)` is known only when the shell runs: the
guard would have to guess it, and a guess reads as protection it is not.
Unreadable contributes nothing is the guard's documented design: it is advice
for agents that run the plugin, not a control, and the knowledge repository's
own permissions still decide what can change it (see [A PreToolUse guard denies
agent writes into a read-only checkout](../decisions/access-guard-hook.md)).
Expanding the few variables the hook can know (`$PWD` from the call's `cwd`,
`$CLAUDE_PROJECT_DIR`), or denying any write position that holds an expansion
while a read-only root exists, would narrow it. Spencer may revisit the ruling.
See [Agent plugin hooks contract](../interfaces/plugin-hooks-contract.md).
