import { isAbsolute, resolve } from "node:path";
import { stdin, stdout } from "node:process";
import { isRecord } from "../guard/roots.js";
import { classifiedWriteTargets } from "../guard/targets.js";

/**
 * The PostToolUse validate hook's reader for a shell command: the guard's `classifiedWriteTargets`, so both hooks
 * read a command the same way. Input on stdin is `{"command", "cwd", "vars"?}`; output is one `<kind>\t<path>` line
 * per authoring (`write`) or edit-like (`edit`) target, the path absolute. Creating and removing (`other`) is left
 * out. Any failure prints nothing, so the hook checks nothing: it fails open.
 */
export const readTargets = (input: unknown): string => {
	if (!isRecord(input) || typeof input.command !== "string" || typeof input.cwd !== "string") return "";
	if (!isAbsolute(input.cwd)) return "";
	const vars: Record<string, string> = {};
	if (isRecord(input.vars)) {
		for (const [name, value] of Object.entries(input.vars)) if (typeof value === "string") vars[name] = value;
	}
	const lines: Array<string> = [];
	for (const target of classifiedWriteTargets(input.command, input.cwd, { vars })) {
		if (target.kind === "other") continue;
		const path = isAbsolute(target.path) ? target.path : resolve(target.cwd, target.path);
		// The hook reads lines and tab-separated fields: a path that would break either is left out.
		if (/[\t\n\r]/.test(path)) continue;
		lines.push(`${target.kind}\t${path}\n`);
	}
	return lines.join("");
};

const readStdin = async (): Promise<string> => {
	const chunks: Array<Buffer> = [];
	for await (const chunk of stdin) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks).toString("utf8");
};

/** True when this module is the script node was started on, not merely imported (by a test). */
const isEntry = (): boolean => process.argv[1] !== undefined && import.meta.url.endsWith("/write-targets.mjs");

if (isEntry()) {
	try {
		stdout.write(readTargets(JSON.parse(await readStdin())));
	} catch {
		// nothing printed: the hook checks nothing
	}
	process.exitCode = 0;
}
