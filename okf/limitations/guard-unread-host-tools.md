---
type: Limitation
title: The access guard does not read PowerShell or input sent to a running shell
description: The PreToolUse access guard reads Write, Edit, MultiEdit, NotebookEdit, Bash, and Copilot's create, edit, bash, apply_patch and str_replace_editor; a PowerShell command, and text Copilot types into a shell that is already running (write_bash, write_powershell), pass unguarded.
x-okfit-bounds: ../interfaces/plugin-hooks-contract.md
tags:
  - dx
  - compat
sources:
  - resource: ../../plugin/hooks/pre-tool-use/guard.sh
    title: The tool-name table; a tool outside it prints nothing.
  - resource: ../../plugin/src/guard/targets.ts
    title: The shell reader is a POSIX shell parser.
generated:
  by: okfit/claude-code
  at: 2026-12-02T16:45:05Z
status: draft
x-okfit-integrity:
  generated:
    body: a82c1a145399432c
---

# The access guard does not read PowerShell or input sent to a running shell

## Condition

An agent writes under a read-only checkout or bundle with Claude Code's
`PowerShell` tool or Copilot's `powershell` shell tool, or by sending input to a
shell session that is already running (Copilot's `write_bash` and
`write_powershell`).

## Symptom

The guard maps no such tool, so the call is allowed and nothing is printed. The
write lands. `okfit validate` and the knowledge repository's own permissions
still apply to whatever is committed or pushed from it.

## Why it is acceptable, and what would fix it

The guard reads a shell command with a POSIX shell parser (`@effected/shell`).
PowerShell has its own grammar, quoting and aliases (`Set-Content`, `sc`, `>`,
`Out-File`, `ni`), so reading it with that parser would report confident wrong
answers. A running shell's input is a fragment of a session the guard never saw:
its working directory and the command it completes are unknown. Each would need
its own reader, and a guess would read as protection it is not. The guard is
advice for agents that run the plugin, not a control (see [A PreToolUse guard
denies agent writes into a read-only
checkout](../decisions/access-guard-hook.md)). A PowerShell reader, or a host that
reports a tool call's resolved write targets, would close it. See [Agent plugin
hooks contract](../interfaces/plugin-hooks-contract.md).
