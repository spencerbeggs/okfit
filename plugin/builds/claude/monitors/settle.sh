#!/usr/bin/env bash
# monitors/settle.sh — the settle monitor. A long-lived process the host starts with the plugin: while okfit pull
# requests are in flight it polls `okfit bundles settle --remote-only --format json` and prints one fixed-text line when
# something changes that the agent should act on. settle.mjs does the work; this launcher only finds node.
#
# IMPORTANT: stdout is the notification channel, one line per notification. Nothing here may write to it, and the
# monitor's own diagnostics go nowhere a model reads. A missing node or the kill switch ends the script quietly.

case "$0" in
*/*) dir="${0%/*}" ;;
*) dir="." ;;
esac

# Kill switch, as in the hooks (exact string `off`).
[ "${OKFIT_HOOKS:-}" = off ] && exit 0
command -v node >/dev/null 2>&1 || exit 0
[ -f "$dir/settle.mjs" ] || exit 0

# The project directory as pluginfinity's monitor library resolves it (CLAUDE_PROJECT_DIR, else the git root, else the
# working directory); the monitor runs from there. A subshell keeps the library's trap and functions out of this process.
if [ -r "$dir/../lib/pluginfinity/monitor.sh" ]; then
	project=$(
		_pf_lib_dir="$dir/../lib/pluginfinity"
		# shellcheck source=/dev/null
		. "$_pf_lib_dir/monitor.sh" && monitor_project_dir
	) 2>/dev/null || project=""
	[ -z "$project" ] || cd "$project" 2>/dev/null || true
fi

# exec: node receives the host's SIGTERM itself and stops its child before it exits.
exec node "$dir/settle.mjs" 2>/dev/null
