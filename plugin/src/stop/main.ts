import { createHash, randomBytes } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { stdin, stdout } from "node:process";
import { fileURLToPath } from "node:url";
import { cachedSnapshot, defaultCacheDir, runCli } from "../guard/cache.js";
import { isRecord } from "../guard/roots.js";
import type { WouldSubmit } from "./fingerprint.js";
import { fingerprint } from "./fingerprint.js";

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
	/** False when the project is known, without running the CLI, to have no writable checkout. */
	readonly mayHaveEdits?: (projectDir: string) => boolean;
	/** The would-submit rows of `okfit bundles submit --check`; `undefined` when the CLI gave no usable answer. */
	readonly check: (projectDir: string) => ReadonlyArray<WouldSubmit> | undefined;
	/** Reads a checkout-relative file for the fingerprint; defaults to a contained, regular-file-only read. */
	readonly read?: (dir: string, file: string) => Uint8Array | undefined;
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
		if (deps.mayHaveEdits?.(request.project_dir) === false) return ALLOW;
		const pending = deps.check(request.project_dir);
		if (pending === undefined) {
			deps.note("okfit: could not ask the okfit CLI what a submit would send; not reminding.");
			return ALLOW;
		}
		const rows = pending.filter((row) => row.paths.length > 0);
		if (rows.length === 0) return ALLOW;
		const current = fingerprint(rows, request.project_dir, deps.read);
		if (deps.state.read(request.session_id) === current) return ALLOW;
		// Remember before blocking: a reminder that cannot be remembered would repeat on every stop (Copilot sends no
		// stop_hook_active), so a failed write allows.
		try {
			deps.state.write(request.session_id, current);
		} catch {
			deps.note("okfit: could not record the stop reminder; not reminding about unsubmitted edits.");
			return ALLOW;
		}
		return { decision: "block", reason: rows.map((row) => reasonFor(row.checkout)).join("\n") };
	} catch {
		deps.note("okfit: the stop reminder failed unexpectedly; allowing the stop.");
		return ALLOW;
	}
};

const CHECK_SCHEMA = "okfit.bundles.submit/1";
/** Outcomes that need no word on stderr: a candidate that is simply not one, or a repository with no `[contribute]`. */
const QUIET_REFUSALS = new Set(["no-contribute", "read-only", "unmanaged", "not-present"]);
const NOTED = new Set(["refused", "conflict", "invalid", "failed"]);

/**
 * The would-submit rows of a `okfit bundles submit --check --format json` document. In check mode a would-submit
 * outcome is `submitted` with no `pr` and no `branch`; a conflict, invalid tree, failure or a real refusal is noted and
 * skipped; every other outcome has nothing to remind about. `undefined` for anything that is not the document (an
 * error envelope included).
 */
export const readOutcomes = (value: unknown, note: (text: string) => void): ReadonlyArray<WouldSubmit> | undefined => {
	if (!isRecord(value) || value.schema !== CHECK_SCHEMA || !Array.isArray(value.outcomes)) return undefined;
	const rows: Array<WouldSubmit> = [];
	for (const entry of value.outcomes as ReadonlyArray<unknown>) {
		if (!isRecord(entry) || typeof entry.checkout !== "string" || typeof entry.outcome !== "string") continue;
		if (NOTED.has(entry.outcome)) {
			if (!(entry.outcome === "refused" && typeof entry.code === "string" && QUIET_REFUSALS.has(entry.code))) {
				note(`okfit: ${entry.checkout} is ${entry.outcome} for a submit check; not reminding about it.`);
			}
			continue;
		}
		if (entry.outcome !== "submitted" || entry.pr !== undefined || entry.branch !== undefined) continue;
		const paths = Array.isArray(entry.paths) ? entry.paths.filter((p): p is string => typeof p === "string") : [];
		rows.push({ checkout: entry.checkout, ...(typeof entry.path === "string" ? { path: entry.path } : {}), paths });
	}
	return rows;
};

/** The state file of a session: its id flattened to a safe name, plus a short hash of the raw id so two ids never share one. */
export const safeSessionFile = (dir: string, sessionId: string): string => {
	const name = sessionId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
	const tag = createHash("sha256").update(sessionId).digest("hex").slice(0, 12);
	return join(dir, `${name === "" ? "_" : name}-${tag}.json`);
};

const STALE_MS = 30 * 24 * 60 * 60 * 1000;

/** Removes state files nobody has touched in 30 days. Best effort. */
const prune = (dir: string): void => {
	try {
		const cutoff = Date.now() - STALE_MS;
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".json")) continue;
			try {
				const file = join(dir, name);
				if (statSync(file).mtimeMs < cutoff) unlinkSync(file);
			} catch {
				// skip what cannot be read or removed
			}
		}
	} catch {
		// nothing to prune
	}
};

/** Session state in files under `dir`, one per session, written owner-only (exclusively, then renamed into place). */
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
		const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
		writeFileSync(temp, JSON.stringify({ fingerprint: value }), { mode: 0o600, flag: "wx" });
		renameSync(temp, file);
		prune(dir);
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
			verdict = decideStop(request, {
				mayHaveEdits: (projectDir) => {
					const snapshot = cachedSnapshot(projectDir, defaultCacheDir());
					return snapshot?.envelope.writableCheckouts !== 0;
				},
				check: (projectDir) => {
					const checked = runCli(projectDir, process.env, ["bundles", "submit", "--check", "--format", "json"], 10000);
					return checked === undefined ? undefined : readOutcomes(parseJson(checked.stdout), note);
				},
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
