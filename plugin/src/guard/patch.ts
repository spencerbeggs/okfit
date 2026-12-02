import type { WriteTarget } from "./targets.js";

/**
 * A header line of an apply_patch body that names a file it writes, deletes or moves a file to: any case, any
 * spaces or tabs after `***`, between the words and around the colon. Looser than the reference grammar, since
 * Copilot's own parser is unknown and a wrong match costs only a false deny.
 */
const HEADER = /^\*\*\*\s*(?:add\s+file|update\s+file|delete\s+file|move\s+to)\s*:\s*(.+)$/i;

/**
 * The files an apply_patch body (the `*** Begin Patch` … `*** End Patch` format Copilot's apply_patch tool takes)
 * adds, updates, deletes or moves a file to, each resolved against `cwd`. It reads at least as loosely as the
 * reference parser (OpenAI codex `apply-patch`): every line is trimmed, so padding, indentation and a heredoc
 * wrapper (`apply_patch <<'EOF'`) do not hide a header, and no `*** Begin Patch` line is required. Reading too
 * much costs a false deny; an added (`+`) or removed (`-`) line never matches, since a header opens with `***`.
 */
export const patchTargets = (patch: string, cwd: string): ReadonlyArray<WriteTarget> => {
	const out: Array<WriteTarget> = [];
	for (const line of patch.split(/\r?\n/)) {
		const path = HEADER.exec(line.trim())?.[1]?.trim();
		if (path !== undefined && path !== "") out.push({ path, cwd });
	}
	return out;
};
