#!/usr/bin/env bash
# hooks/pre-tool-use/guard.sh — PreToolUse hook on the host's file-writing
# tools and its shell tool. It asks the bundled guard.mjs whether the call
# writes into a path this project mounts read-only (access = "read"), and
# denies the call before it lands when it does.
#
# This wrapper only maps each host's tool names and input keys onto the
# script's six names (Write, Edit, MultiEdit, NotebookEdit, Bash, Patch) and turns
# its verdict into the host's deny. The script resolves the okfit CLI itself
# (OKFIT_CLI_CMD, the project's node_modules/.bin, then PATH) and caches what
# it learns, so this hook never reads the CLI. The guard fails open: no Node,
# no CLI, a bad answer all allow the call.
#
# IMPORTANT: nothing in this script may write to stdout except the single
# hook_noop / hook_deny call that ends each branch. No tool input value (a
# command can be megabytes) ever travels as a process argument or through the
# environment: values move only through pipes and shell variables. There is no
# `set -e`: every step that can fail ends in a noop with one `okfit: ` line.

# When this hook started, in epoch ms, before anything reads the input: the
# guard measures its hard time cap from here, so jq's time on a huge input
# counts. Bash 5's EPOCHREALTIME gives microseconds; bash 3.2 falls back to
# whole seconds, rounded down, which only makes the cap earlier.
if [ -n "${EPOCHREALTIME:-}" ]; then
	started_ms=${EPOCHREALTIME//[!0-9]/}
	started_ms=${started_ms%???}
else
	started_ms=$(date +%s 2>/dev/null)000
fi
case "$started_ms" in '' | *[!0-9]*) started_ms=0 ;; esac
started_ms=$((10#$started_ms))

# This script's own directory: `bash guard.sh` leaves $0 without a slash.
case "$0" in
*/*) dir="${0%/*}" ;;
*) dir="." ;;
esac

# The pluginfinity library reads the event from stdin, reports a failure of its
# own as a logged no-op, and exits 0.
# shellcheck source=/dev/null
. "$dir/../lib/pluginfinity/hook.sh"

# Kill switch, as in the other hooks.
case "${OKFIT_HOOKS:-}" in off)
	hook_noop
	exit 0
	;;
esac

allow() { # reason
	[ -z "${1:-}" ] || echo "okfit: $1 the access guard is allowing this call." >&2
	hook_noop
	exit 0
}

# The input is read through hook_envelope, which gives both hosts one Claude
# shape: hook_input alone misses Copilot's `path` key when the arguments come
# as the toolArgs string.
if [ "${_pf_input_ok:-0}" != 1 ]; then
	allow "could not read the hook input;"
fi
envelope=$(hook_envelope claude 2>/dev/null) || allow "could not read the hook input;"
project_dir=$(hook_project_dir 2>/dev/null) || project_dir=""
[ -n "$project_dir" ] || allow "could not find the project directory;"

# One jq call maps the host's tool name onto the script's (Claude Code spells
# them Write, Edit, MultiEdit, NotebookEdit and Bash; Copilot spells them
# create, edit and bash: pluginfinity's tool table has Write=create and
# Edit and MultiEdit=edit) and builds the request. Copilot's apply_patch
# becomes Patch, its body read as Copilot reads it (the input itself when it is
# a string, else its input or patch key), and str_replace_editor becomes Edit
# with its path, except a view. A tool it does not map, such as PowerShell, is
# not guarded and prints nothing (okf/limitations/guard-unread-host-tools.md).
request=$(printf '%s' "$envelope" | jq -c --arg project_dir "$project_dir" --argjson started_ms "$started_ms" '
	(.tool_input // {}) as $in
	| ({Write: "Write", create: "Write", Edit: "Edit", edit: "Edit", MultiEdit: "MultiEdit",
	  NotebookEdit: "NotebookEdit", Bash: "Bash", bash: "Bash", apply_patch: "Patch",
	  str_replace_editor: (if ($in | type) == "object" and $in.command == "view" then null else "Edit" end)}[.tool_name // ""]) as $tool
	| def opt($k): [$in | if type == "object" then .[$k] else null end | select(type == "string" and . != "")]
	    | if length > 0 then {($k): .[0]} else {} end;
	def patch: [$in | if type == "string" then . elif type == "object" then (.input // .patch) else null end
	    | select(type == "string" and . != "")] | if length > 0 then {patch: .[0]} else {} end;
	def path_key: if $in | type == "object" and (.file_path | type) != "string" and (.path | type) == "string"
	    then {file_path: $in.path} else {} end;
	if $tool == null then empty else
	  {tool: $tool, cwd: ((.cwd | select(type == "string" and . != "")) // $project_dir), project_dir: $project_dir}
	  + (if $started_ms > 0 then {started_ms: $started_ms} else {} end)
	  + opt("file_path") + path_key + opt("notebook_path") + opt("command")
	  + (if $tool == "Patch" then patch else {} end)
	end' 2>/dev/null) || allow "could not read the tool call;"
[ -n "$request" ] || {
	hook_noop
	exit 0
}

command -v node >/dev/null 2>&1 || allow "Node.js not found;"

# The script always exits 0 and prints one verdict line; anything else is an allow.
verdict=$(printf '%s' "$request" | node "$dir/guard.mjs") || verdict=""
case "$verdict" in
'{"decision":"allow"}')
	hook_noop
	;;
'')
	allow "the access guard failed;"
	;;
*)
	reason=$(printf '%s' "$verdict" | jq -r 'select(.decision == "deny") | .reason // empty' 2>/dev/null) || reason=""
	if [ -n "$reason" ]; then
		hook_deny "$reason"
	else
		hook_noop
	fi
	;;
esac
exit 0
