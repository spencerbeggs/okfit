import type { WriteTarget } from "./targets.js";

/** The header lines of an apply_patch body that name a file it writes, deletes or moves a file to. */
const HEADER = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/;

/**
 * The files an apply_patch body (the `*** Begin Patch` … `*** End Patch` format Copilot's apply_patch tool takes)
 * adds, updates, deletes or moves a file to, each resolved against `cwd`. A header counts only at the start of a
 * line, so a hunk's added or context line never reads as one. Text that does not open with `*** Begin Patch`
 * yields nothing.
 */
export const patchTargets = (patch: string, cwd: string): ReadonlyArray<WriteTarget> => {
	const lines = patch.split(/\r?\n/);
	if (lines[0]?.trim() !== "*** Begin Patch") return [];
	const out: Array<WriteTarget> = [];
	for (const line of lines) {
		const path = HEADER.exec(line)?.[1]?.trim();
		if (path !== undefined && path !== "") out.push({ path, cwd });
	}
	return out;
};
