#!/usr/bin/env bash
# hooks/pre-tool-use/guard.sh — PreToolUse hook on the host's file-writing
# tools and its shell tool. It asks the bundled guard.mjs whether the call
# writes into a path this project mounts read-only (access = "read"), and
# denies the call before it lands when it does.
#
# This wrapper only maps each host's tool names and input keys onto the
# script's five names (Write, Edit, MultiEdit, NotebookEdit, Bash) and turns
# its verdict into the host's deny. The script resolves the okfit CLI itself
# (OKFIT_CLI_CMD, the project's node_modules/.bin, then PATH) and caches what
# it learns, so this hook never reads the CLI. The guard fails open: no Node,
# no CLI, a bad answer all allow the call.
#
# IMPORTANT: nothing in this script may write to stdout except the single
# hook_noop / hook_deny call that ends each branch.

set -euo pipefail

# shellcheck source=/dev/null
. "$(dirname "$0")/../lib/pluginfinity/hook.sh"

# The host's tool name, mapped onto the script's. Claude Code spells them
# Write, Edit, MultiEdit, NotebookEdit and Bash; Copilot spells them create,
# edit and bash (pluginfinity's tool table: Write=create, Edit and
# MultiEdit=edit). Any other tool, such as apply_patch, is not guarded.
#
# The input is read through hook_envelope, which gives both hosts one Claude
# shape: hook_input alone misses Copilot's `path` key when the arguments come
# as the toolArgs string.
envelope=$(hook_envelope claude 2>/dev/null) || envelope="{}"
field() { printf '%s' "$envelope" | jq -r --arg k "$1" '.[$k] // empty' 2>/dev/null; }
tool_field() { printf '%s' "$envelope" | jq -r --arg k "$1" '(.tool_input // {})[$k] // empty' 2>/dev/null; }

tool=""
case "$(field tool_name)" in
Write | create) tool=Write ;;
Edit | edit) tool=Edit ;;
MultiEdit) tool=MultiEdit ;;
NotebookEdit) tool=NotebookEdit ;;
Bash | bash) tool=Bash ;;
esac
if [ -z "$tool" ]; then
	hook_noop
	exit 0
fi

if ! command -v node >/dev/null 2>&1; then
	echo "okfit: Node.js not found; the access guard is allowing this call." >&2
	hook_noop
	exit 0
fi

project_dir=$(hook_project_dir)
cwd=$(field cwd)
[ -n "$cwd" ] || cwd="$project_dir"

request=$(jq -nc \
	--arg tool "$tool" \
	--arg file_path "$(tool_field file_path)" \
	--arg notebook_path "$(tool_field notebook_path)" \
	--arg command "$(tool_field command)" \
	--arg cwd "$cwd" \
	--arg project_dir "$project_dir" \
	'{tool: $tool, cwd: $cwd, project_dir: $project_dir}
	 + (if $file_path != "" then {file_path: $file_path} else {} end)
	 + (if $notebook_path != "" then {notebook_path: $notebook_path} else {} end)
	 + (if $command != "" then {command: $command} else {} end)')

# The script always exits 0 and prints one verdict line; anything else is an allow.
verdict=$(printf '%s' "$request" | node "$(dirname "$0")/guard.mjs" || true)
if [ "$(printf '%s' "$verdict" | jq -r '.decision // empty' 2>/dev/null)" = deny ]; then
	hook_deny "$(printf '%s' "$verdict" | jq -r '.reason')"
else
	hook_noop
fi
