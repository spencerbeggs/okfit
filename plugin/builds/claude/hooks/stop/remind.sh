#!/usr/bin/env bash
# hooks/stop/remind.sh — Stop hook. When a writable mounted checkout holds valid
# knowledge edits that are not submitted, it blocks the stop once per distinct set
# of edits and tells the agent to finish the okf-finalize sweep and run
# `okfit bundles submit`. It never submits anything itself.
#
# This wrapper maps the host's event onto the bundled remind.mjs request and turns
# its verdict into the host's block (hook_block: `{"decision":"block","reason":…}`
# on Claude Code and on Copilot). The script runs `okfit bundles submit --check`
# itself, remembers the last fingerprint per session under the user state
# directory, and fails open: no Node, no CLI, a timeout, a bad answer all allow
# the stop.
#
# IMPORTANT: nothing in this script may write to stdout except the single
# hook_noop / hook_block call that ends each branch. There is no `set -e`: every
# step that can fail ends in a noop with one `okfit: ` line on stderr.

# This script's own directory: `bash remind.sh` leaves $0 without a slash.
case "$0" in
*/*) dir="${0%/*}" ;;
*) dir="." ;;
esac

# The pluginfinity library reads the event, reports a failure of its own as a
# logged no-op, and exits 0.
# shellcheck source=/dev/null
. "$dir/../lib/pluginfinity/hook.sh"

# Kill switch, as in the other hooks.
case "${OKFIT_HOOKS:-}" in off)
	hook_noop
	exit 0
	;;
esac

allow() { # reason
	[ -z "${1:-}" ] || echo "okfit: $1 allowing this stop." >&2
	hook_noop
	exit 0
}

if [ "${_pf_input_ok:-0}" != 1 ]; then
	allow "could not read the hook input;"
fi
# hook_envelope gives both hosts one Claude shape (Copilot's sessionId becomes session_id).
envelope=$(hook_envelope claude 2>/dev/null) || allow "could not read the hook input;"
project_dir=$(hook_project_dir 2>/dev/null) || project_dir=""
[ -n "$project_dir" ] || allow "could not find the project directory;"

request=$(printf '%s' "$envelope" | jq -c --arg project_dir "$project_dir" '
	{stop_hook_active: (.stop_hook_active == true),
	 session_id: ((.session_id | select(type == "string")) // ""),
	 project_dir: $project_dir}' 2>/dev/null) || allow "could not read the stop event;"
[ -n "$request" ] || allow "could not read the stop event;"

command -v node >/dev/null 2>&1 || allow "Node.js not found;"

# The script always exits 0 and prints one verdict line; anything else is an allow.
verdict=$(printf '%s' "$request" | node "$dir/remind.mjs") || verdict=""
case "$verdict" in
'{"decision":"allow"}')
	hook_noop
	;;
'')
	allow "the stop reminder failed;"
	;;
*)
	reason=$(printf '%s' "$verdict" | jq -r 'select(.decision == "block") | .reason // empty' 2>/dev/null) || reason=""
	if [ -n "$reason" ]; then
		hook_block "$reason"
	else
		hook_noop
	fi
	;;
esac
exit 0
