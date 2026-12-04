---
"@okfit/ai-plugins": minor
---

## Features

### Session start settles in-flight pull requests

* When a writable knowledge checkout is mounted, session start runs `okfit bundles settle`: in the foreground on `startup`, and with `--remote-only` (which never changes the checkout's files) on any other source. The call is bounded at 8 seconds and never fails the hook.
* It adds one fixed-text line per checkout that needs the agent: a change that needs resolving, a foreground update to run, a failed update, a conflicted file, or a pull request that landed or was withdrawn. The lines carry only a checkout name, a topic and a pull request number, never text from the knowledge repository or GitHub.
* The SessionStart hook timeout rises from 10 to 20 seconds to fit the extra call.
* The line for a change that needs the agent follows settle's `next` word: the submit command only when a submit of that topic updates the pull request, the `--drop` command when no submit can fix it, else `okfit bundles settle <checkout>`.
* A refused checkout (exit 64) no longer hides the lines of the other checkouts in the same document.

### Stop reminder

The Stop reminder now names an entry whose conflict is resolved but not yet submitted, and a checkout whose move after an update is unfinished, each with the command to run.

### Settle monitor (Claude Code only)

A new monitor polls `okfit bundles settle --remote-only` while pull requests are in flight and prints the same fixed-text lines, chosen by settle's `next` word; a run that refuses one checkout still reports the others. A checkout with nothing in flight makes no call. GitHub Copilot has no monitors, so its build omits it and the session-start hook covers it. `OKFIT_HOOKS=off` ends the monitor.

### Skills

The `okf-finalize` skill covers the settle outcomes: how to resolve a `needs-resolution` entry and resubmit under the same topic, what to do for `needs-foreground`, and when to stop and report.
