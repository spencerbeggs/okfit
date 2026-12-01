---
"@okfit/ai-plugins": minor
---

## Features

Part of [#443](https://github.com/spencerbeggs/okfit/issues/443); delivers the first piece of [#448](https://github.com/spencerbeggs/okfit/issues/448).

### Access guard hook

A new `PreToolUse` hook denies an agent's write into a read-only checkout before it lands, in Claude Code and in GitHub Copilot.

* A `Write`, `Edit`, `MultiEdit` or `NotebookEdit` (Copilot: `create`, `edit`) whose path lies under a checkout or bundle with `access = "read"` is denied. A checkout's access defaults to `read`, and the whole checkout is protected, not only its bundle directories.
* A `Bash` command that reads as writing or deleting there is denied: redirections, `tee`, `cp`, `mv`, `rm`, `sed -i` and similar, and the literal string of `bash -c`, `sh -c`, `zsh -c` and `eval`. `git` and `okfit` commands are never denied.
* The deny message names the path, the checkout or bundle, the config that made it read-only, and the two ways forward.
* The decision comes from a bundled Node script that asks `okfit context` and caches the answer in a private file under the OS temp directory until a config file changes. A call with nothing read-only costs about 112 ms warm.

### Limits

* It is a guard, not a control. A target the shell would expand, a command it cannot read, a command over 262144 characters, and a host tool outside the five it handles (an `apply_patch`-style tool, Claude Code's PowerShell tool) pass.
* With no Node, no CLI, an older CLI or any error, the call is allowed and one stderr line starting `okfit: ` is written.
* It has no kill switch, and `OKFIT_HOOKS=off` does not disable it.
* No CLI change; the plugin's minimum CLI version is unchanged.
