---
type: Limitation
title: The access guard does not read a write target built from an expansion
description: A shell write whose target starts with a variable or command substitution ($PWD/…, $d/…, $(…)), or a relative write after a cd through one, is not read by the PreToolUse access guard, so a write into a read-only checkout or bundle through one is allowed.
x-okfit-bounds: ../interfaces/plugin-hooks-contract.md
tags:
  - dx
sources:
  - resource: ../../plugin/src/guard/targets.ts
    title: A word that starts with an expansion has no literal prefix, so it contributes no target.
generated:
  by: okfit/claude-code
  at: 2026-12-02T21:19:15Z
status: draft
x-okfit-integrity:
  generated:
    body: 4bb5b2510c586005
---

# The access guard does not read a write target built from an expansion

## Condition

An agent writes or deletes under a read-only checkout or bundle with a shell
command whose target starts with an expansion: `echo x > "$PWD/okf/ro/a.md"`,
`d=okf/ro; rm "$d/a.md"`, or `rm "$(pwd)/okf/ro/a.md"`. Or it changes directory
through one, `cd "$d" && rm a.md`, and writes relative to where it landed.

## Symptom

The guard reads literal words, a glob by what it could match, and a word with a
literal prefix followed by an expansion as an open glob on that prefix:
`rm okf/ro/$f`, `rm okf/ro/$f*` and `rm okf/ro/${f}.md` deny, since the prefix is
inside the root, and so does `rm okf/r$x/a.md`, whose prefix could reach it. A
word that starts with an expansion has no prefix, so it is not a target and the
call is allowed: the write lands. Literal text after the expansion in the same
component is ignored, and a `..` later in the word climbs the prefix's directory
once each (`rm okf/rw/$f/../../ro/a.md` denies). A `cd` through any word with an
expansion or a glob leaves the working directory unknown, so every relative write
after it in that script is dropped, not judged: `cd "$d" && rm a.md`, and also
`cd okf/rw/$d && rm ../../ro/a.md`, whose prefix `okf/rw` is judged but whose
later write is not. The same holds for a `cd` the guard cannot follow
at all: one inside a compound command (`if ! cd /x; then rm a.md; fi`,
`{ cd /x; }`, `while cd /x; do …; done`), and `cd -`. Each leaves the working
directory unknown for the rest of that script, so later relative writes, such as
`cd /tmp; cd -; rm okf/ro/a.md`, are not judged. A parse with diagnostics falls back to judging the
literal text before each expansion, which catches some of these, not all.

An expansion's own value can still hold `..`, so `rm okf/rw/$f` with
`f=../ro/a.md` is allowed too: the prefix is judged where it points as written.

## Why it is acceptable, and what would fix it

The value of `$PWD`, `$d` or `$(…)` is known only when the shell runs: the
guard would have to guess it, and a guess reads as protection it is not.
Unreadable contributes nothing is the guard's documented design: it is advice
for agents that run the plugin, not a control, and the knowledge repository's
own permissions still decide what can change it (see [A PreToolUse guard denies
agent writes into a read-only checkout](../decisions/access-guard-hook.md)).
Expanding the few variables the hook can know (`$PWD` from the call's `cwd`,
`$CLAUDE_PROJECT_DIR`), or denying any write position, and any `cd`, that starts
with an expansion while a read-only root exists, would narrow it. Spencer may
revisit the ruling. See [Agent plugin hooks contract](../interfaces/plugin-hooks-contract.md).
