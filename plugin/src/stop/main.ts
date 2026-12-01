import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { stdin, stdout } from "node:process";
import { fileURLToPath } from "node:url";
import { runCli } from "../guard/cache.js";
import { isRecord } from "../guard/roots.js";
import type { WouldSubmit } from "./fingerprint.js";
import { fingerprint, readFileBytes } from "./fingerprint.js";

export interface StopRequest {
	readonly stop_hook_active: boolean;
	readonly session_id: string;
	readonly project_dir: string;
}

export type StopVerdict = { readonly decision: "allow" } | { readonly decision: "block"; readonly reason: string };

export interface StopState {
	/** The last fingerprint reminded about for this session. */
	readonly read: (sessionId: string) => string | undefined;
	readonly write: (sessionId: string, value: string) => void;
}

export interface StopDeps {
	/** The would-submit rows of `okfit bundles submit --check`; `undefined` when the CLI gave no usable answer. */
	readonly check: (projectDir: string) => ReadonlyArray<WouldSubmit> | undefined;
	/** The directory of a checkout by name. */
	readonly checkoutDir: (projectDir: string, checkout: string) => string | undefined;
	readonly readFile: (absolute: string) => Uint8Array | undefined;
	readonly state: StopState;
	/** One line for stderr. */
	readonly note: (text: string) => void;
}

const ALLOW: StopVerdict = { decision: "allow" };

const reasonFor = (checkout: string): string =>
	`okfit: ${checkout} has valid knowledge edits that are not submitted. Finish the okf-finalize sweep and run \`okfit bundles submit --topic <slug> --title <text>\`.`;

/** Allow the stop, or block it once per distinct set of unsubmitted edits. Never throws: anything unexpected is an allow. */
export const decideStop = (request: StopRequest, deps: StopDeps): StopVerdict => {
	try {
		if (request.stop_hook_active) return ALLOW;
		if (request.session_id === "") {
			deps.note("okfit: the stop hook was given no session id; not reminding about unsubmitted edits.");
			return ALLOW;
		}
		const pending = deps.check(request.project_dir);
		if (pending === undefined) {
			deps.note("okfit: could not ask the okfit CLI what a submit would send; not reminding.");
			return ALLOW;
		}
		const rows = pending.filter((row) => row.paths.length > 0);
		if (rows.length === 0) return ALLOW;
		const current = fingerprint(rows, (checkout) => deps.checkoutDir(request.project_dir, checkout), deps.readFile);
		if (deps.state.read(request.session_id) === current) return ALLOW;
		try {
			deps.state.write(request.session_id, current);
		} catch {
			// the reminder still goes out; stop_hook_active ends the loop
		}
		return { decision: "block", reason: rows.map((row) => reasonFor(row.checkout)).join("\n") };
	} catch {
		deps.note("okfit: the stop reminder failed unexpectedly; allowing the stop.");
		return ALLOW;
	}
};

const CHECK_SCHEMA = "okfit.bundles.submit/1";
const NOT_REMINDED = new Set(["refused", "conflict", "invalid", "failed"]);

/**
 * The would-submit rows of a `okfit bundles submit --check --format json` document. In check mode a would-submit
 * outcome is `submitted` with no `pr` and no `branch`; a refusal, conflict, invalid tree or failure is noted and
 * skipped; every other outcome has nothing to remind about. `undefined` for anything that is not the document (an
 * error envelope included).
 */
export const readOutcomes = (value: unknown, note: (text: string) => void): ReadonlyArray<WouldSubmit> | undefined => {
	if (!isRecord(value) || value.schema !== CHECK_SCHEMA || !Array.isArray(value.outcomes)) return undefined;
	const rows: Array<WouldSubmit> = [];
	for (const entry of value.outcomes as ReadonlyArray<unknown>) {
		if (!isRecord(entry) || typeof entry.checkout !== "string" || typeof entry.outcome !== "string") continue;
		if (NOT_REMINDED.has(entry.outcome)) {
			note(`okfit: ${entry.checkout} is ${entry.outcome} for a submit check; not reminding about it.`);
			continue;
		}
		if (entry.outcome !== "submitted" || entry.pr !== undefined || entry.branch !== undefined) continue;
		const paths = Array.isArray(entry.paths) ? entry.paths.filter((p): p is string => typeof p === "string") : [];
		rows.push({ checkout: entry.checkout, paths });
	}
	return rows;
};

/** A checkout's directory by name, from the `checkouts` of `okfit context --format json`, resolved against the project. */
export const fileFromEnvelope = (envelope: unknown, projectDir: string): ((name: string) => string | undefined) => {
	const dirs = new Map<string, string>();
	if (isRecord(envelope) && Array.isArray(envelope.checkouts)) {
		for (const entry of envelope.checkouts as ReadonlyArray<unknown>) {
			if (isRecord(entry) && typeof entry.name === "string" && typeof entry.path === "string") {
				dirs.set(entry.name, isAbsolute(entry.path) ? entry.path : resolve(projectDir, entry.path));
			}
		}
	}
	return (name) => dirs.get(name);
};

/** The state file of a session, its id flattened to a filename that cannot leave `dir`. */
export const safeSessionFile = (dir: string, sessionId: string): string => {
	const name = sessionId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128);
	return join(dir, `${name === "" ? "_" : name}.json`);
};

/** Session state in files under `dir`, one per session, written owner-only and renamed into place. */
export const fileState = (dir: string): StopState => ({
	read: (sessionId) => {
		try {
			const parsed: unknown = JSON.parse(readFileSync(safeSessionFile(dir, sessionId), "utf8"));
			return isRecord(parsed) && typeof parsed.fingerprint === "string" ? parsed.fingerprint : undefined;
		} catch {
			return undefined;
		}
	},
	write: (sessionId, value) => {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const file = safeSessionFile(dir, sessionId);
		const temp = `${file}.${process.pid}.tmp`;
		writeFileSync(temp, JSON.stringify({ fingerprint: value }), { mode: 0o600 });
		renameSync(temp, file);
	},
});

/** `<user state dir>/okfit/stop-remind`: $XDG_STATE_HOME when absolute, else ~/.local/state. */
export const defaultStateDir = (env: NodeJS.ProcessEnv): string => {
	const xdg = env.XDG_STATE_HOME;
	const base = xdg !== undefined && isAbsolute(xdg) ? xdg : join(homedir(), ".local", "state");
	return join(base, "okfit", "stop-remind");
};

const asRequest = (value: unknown): StopRequest | undefined => {
	if (!isRecord(value) || typeof value.project_dir !== "string") return undefined;
	return {
		stop_hook_active: value.stop_hook_active === true,
		session_id: typeof value.session_id === "string" ? value.session_id : "",
		project_dir: value.project_dir,
	};
};

const readStdin = async (): Promise<string> => {
	const chunks: Array<Buffer> = [];
	for await (const chunk of stdin) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks).toString("utf8");
};

const parseJson = (text: string): unknown => {
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return undefined;
	}
};

const run = async (): Promise<void> => {
	let verdict: StopVerdict = ALLOW;
	const note = (text: string): void => {
		process.stderr.write(`${text}\n`);
	};
	try {
		const request = asRequest(parseJson(await readStdin()));
		if (request !== undefined) {
			let dirs: ((name: string) => string | undefined) | undefined;
			verdict = decideStop(request, {
				check: (projectDir) => {
					const checked = runCli(projectDir, process.env, ["bundles", "submit", "--check", "--format", "json"], 8000);
					if (checked === undefined) return undefined;
					const rows = readOutcomes(parseJson(checked.stdout), note);
					if (rows === undefined || rows.length === 0) return rows;
					const context = runCli(projectDir, process.env, ["context", "--format", "json"], 5000);
					dirs = fileFromEnvelope(context === undefined ? undefined : parseJson(context.stdout), projectDir);
					return rows;
				},
				checkoutDir: (_projectDir, checkout) => dirs?.(checkout),
				readFile: readFileBytes,
				state: fileState(defaultStateDir(process.env)),
				note,
			});
		}
	} catch {
		note("okfit: the stop reminder failed unexpectedly; allowing the stop.");
	}
	stdout.write(`${JSON.stringify(verdict)}\n`);
};

/** True when this module is the script node was started on, not merely imported (by a test). */
const isEntry = (): boolean => {
	const entry = process.argv[1];
	if (entry === undefined) return false;
	try {
		return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
};

if (isEntry()) {
	process.on("uncaughtException", () => {
		process.stderr.write("okfit: the stop reminder failed unexpectedly; allowing the stop.\n");
		stdout.write(`${JSON.stringify(ALLOW)}\n`);
		process.exit(0);
	});
	await run();
	process.exitCode = 0;
}
