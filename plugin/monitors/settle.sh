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

# exec: node receives the host's SIGTERM itself and stops its child before it exits.
exec node "$dir/settle.mjs" 2>/dev/null
