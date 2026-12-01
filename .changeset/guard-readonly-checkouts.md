---
"@okfit/ai-plugins": minor
---

## Features

Part of [#443](https://github.com/spencerbeggs/okfit/issues/443); delivers the first piece of [#448](https://github.com/spencerbeggs/okfit/issues/448).

### Access guard hook

A new `PreToolUse` hook denies an agent's write into a read-only checkout before it lands, in Claude Code and in GitHub Copilot.

* A `Write`, `Edit`, `MultiEdit` or `NotebookEdit` (Copilot: `create`, `edit`) whose path lies under a checkout or bundle with `access = "read"` is denied. A checkout's access defaults to `read`, and the whole checkout is protected, not only its bundle directories.
* A `Bash` command that reads as writing or deleting there is denied: redirections, `tee`, `cp`, `mv`, `rm`, `sed -i` and similar, and the literal string of `-c` on `bash`, `sh`, `zsh`, `dash` and `ksh`, and of `eval`, nested up to 8 levels. The operands of a `git` or `okfit` command are never read as writes, but an output redirection on any command is, and so is another command on the same line.
* The deny message names the path (the resolved absolute path when the target was relative), the checkout or bundle, the config that made it read-only, and the two ways forward.
* The decision comes from a bundled Node script that asks `okfit context` and caches the answer in a private file under the OS temp directory until a config file changes. A call with nothing read-only costs about 112 ms warm.

### Limits

* It is a guard, not a control. A target the shell would expand, a command it cannot read, a command over 262144 characters, and a host tool outside the five it handles (an `apply_patch`-style tool, Claude Code's PowerShell tool) pass.
* With no Node, no CLI found, a CLI that fails or prints something unreadable, unreadable hook input or an exception, the call is allowed and one stderr line starting `okfit: ` is written. An older CLI gives no roots and the call is allowed silently.
* `OKFIT_HOOKS=off` disables it, as it does the other hooks.
* No CLI change; the plugin's minimum CLI version is unchanged.
