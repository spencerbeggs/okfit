import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { stdin, stdout } from "node:process";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
// src/guard/roots.ts
/** A plain object (not an array, not null). */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
// src/guard/cache.ts
/**
* Runs the okfit CLI with `args`, resolved as the hooks do: $OKFIT_CLI_CMD (word-split),
* <projectDir>/node_modules/.bin/okfit, then `okfit` on PATH. A non-zero exit still returns what was printed;
* `undefined` when the CLI could not run at all (not found, timed out, printed nothing).
*/
const runCli = (projectDir, env, args, timeoutMs) => {
	try {
		const override = env.OKFIT_CLI_CMD;
		let command;
		if (override !== void 0 && override !== "") command = override.split(/\s+/).filter((word) => word !== "");
		else {
			const local = join(projectDir, "node_modules", ".bin", "okfit");
			command = [existsSync(local) ? local : "okfit"];
		}
		const [program, ...lead] = command;
		if (program === void 0) return void 0;
		try {
			return {
				stdout: execFileSync(program, [...lead, ...args], {
					cwd: projectDir,
					env,
					timeout: timeoutMs,
					maxBuffer: 16777216,
					stdio: [
						"ignore",
						"pipe",
						"ignore"
					],
					encoding: "utf8"
				}),
				status: 0
			};
		} catch (error) {
			const failed = error;
			if (typeof failed.status === "number" && typeof failed.stdout === "string" && failed.stdout !== "") return {
				stdout: failed.stdout,
				status: failed.status
			};
			return;
		}
	} catch {
		return;
	}
};
// src/stop/fingerprint.ts
/** The bytes of a file, or `undefined` when it cannot be read. */
const readFileBytes = (path) => {
	try {
		return readFileSync(path);
	} catch {
		return;
	}
};
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
/**
* A digest of what a submit would send: the sorted `checkout:path` lines, each followed by the sha256 of that file's
* content when it is readable. A path that leaves its checkout, a checkout with no known directory and an unreadable
* file keep their line and contribute no content hash.
*/
const fingerprint = (items, checkoutDir, readFile) => {
	const lines = items.flatMap((item) => {
		const dir = checkoutDir(item.checkout);
		return item.paths.map((path) => {
			const line = JSON.stringify([item.checkout, path]);
			if (dir === void 0) return line;
			const absolute = resolve(dir, path);
			const inside = relative(dir, absolute);
			if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) return line;
			const bytes = readFile(absolute);
			return bytes === void 0 ? line : `${line} ${sha256(bytes)}`;
		});
	});
	return sha256(lines.sort().join("\n"));
};
// src/stop/main.ts
const ALLOW = { decision: "allow" };
const reasonFor = (checkout) => `okfit: ${checkout} has valid knowledge edits that are not submitted. Finish the okf-finalize sweep and run \`okfit bundles submit --topic <slug> --title <text>\`.`;
/** Allow the stop, or block it once per distinct set of unsubmitted edits. Never throws: anything unexpected is an allow. */
const decideStop = (request, deps) => {
	try {
		if (request.stop_hook_active) return ALLOW;
		if (request.session_id === "") {
			deps.note("okfit: the stop hook was given no session id; not reminding about unsubmitted edits.");
			return ALLOW;
		}
		const pending = deps.check(request.project_dir);
		if (pending === void 0) {
			deps.note("okfit: could not ask the okfit CLI what a submit would send; not reminding.");
			return ALLOW;
		}
		const rows = pending.filter((row) => row.paths.length > 0);
		if (rows.length === 0) return ALLOW;
		const current = fingerprint(rows, (checkout) => deps.checkoutDir(request.project_dir, checkout), deps.readFile);
		if (deps.state.read(request.session_id) === current) return ALLOW;
		try {
			deps.state.write(request.session_id, current);
		} catch {}
		return {
			decision: "block",
			reason: rows.map((row) => reasonFor(row.checkout)).join("\n")
		};
	} catch {
		deps.note("okfit: the stop reminder failed unexpectedly; allowing the stop.");
		return ALLOW;
	}
};
const CHECK_SCHEMA = "okfit.bundles.submit/1";
const NOT_REMINDED = /* @__PURE__ */ new Set([
	"refused",
	"conflict",
	"invalid",
	"failed"
]);
/**
* The would-submit rows of a `okfit bundles submit --check --format json` document. In check mode a would-submit
* outcome is `submitted` with no `pr` and no `branch`; a refusal, conflict, invalid tree or failure is noted and
* skipped; every other outcome has nothing to remind about. `undefined` for anything that is not the document (an
* error envelope included).
*/
const readOutcomes = (value, note) => {
	if (!isRecord(value) || value.schema !== CHECK_SCHEMA || !Array.isArray(value.outcomes)) return void 0;
	const rows = [];
	for (const entry of value.outcomes) {
		if (!isRecord(entry) || typeof entry.checkout !== "string" || typeof entry.outcome !== "string") continue;
		if (NOT_REMINDED.has(entry.outcome)) {
			note(`okfit: ${entry.checkout} is ${entry.outcome} for a submit check; not reminding about it.`);
			continue;
		}
		if (entry.outcome !== "submitted" || entry.pr !== void 0 || entry.branch !== void 0) continue;
		const paths = Array.isArray(entry.paths) ? entry.paths.filter((p) => typeof p === "string") : [];
		rows.push({
			checkout: entry.checkout,
			paths
		});
	}
	return rows;
};
/** A checkout's directory by name, from the `checkouts` of `okfit context --format json`, resolved against the project. */
const fileFromEnvelope = (envelope, projectDir) => {
	const dirs = /* @__PURE__ */ new Map();
	if (isRecord(envelope) && Array.isArray(envelope.checkouts)) {
		for (const entry of envelope.checkouts) if (isRecord(entry) && typeof entry.name === "string" && typeof entry.path === "string") dirs.set(entry.name, isAbsolute(entry.path) ? entry.path : resolve(projectDir, entry.path));
	}
	return (name) => dirs.get(name);
};
/** The state file of a session, its id flattened to a filename that cannot leave `dir`. */
const safeSessionFile = (dir, sessionId) => {
	const name = sessionId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128);
	return join(dir, `${name === "" ? "_" : name}.json`);
};
/** Session state in files under `dir`, one per session, written owner-only and renamed into place. */
const fileState = (dir) => ({
	read: (sessionId) => {
		try {
			const parsed = JSON.parse(readFileSync(safeSessionFile(dir, sessionId), "utf8"));
			return isRecord(parsed) && typeof parsed.fingerprint === "string" ? parsed.fingerprint : void 0;
		} catch {
			return;
		}
	},
	write: (sessionId, value) => {
		mkdirSync(dir, {
			recursive: true,
			mode: 448
		});
		const file = safeSessionFile(dir, sessionId);
		const temp = `${file}.${process.pid}.tmp`;
		writeFileSync(temp, JSON.stringify({ fingerprint: value }), { mode: 384 });
		renameSync(temp, file);
	}
});
/** `<user state dir>/okfit/stop-remind`: $XDG_STATE_HOME when absolute, else ~/.local/state. */
const defaultStateDir = (env) => {
	const xdg = env.XDG_STATE_HOME;
	const base = xdg !== void 0 && isAbsolute(xdg) ? xdg : join(homedir(), ".local", "state");
	return join(base, "okfit", "stop-remind");
};
const asRequest = (value) => {
	if (!isRecord(value) || typeof value.project_dir !== "string") return void 0;
	return {
		stop_hook_active: value.stop_hook_active === true,
		session_id: typeof value.session_id === "string" ? value.session_id : "",
		project_dir: value.project_dir
	};
};
const readStdin = async () => {
	const chunks = [];
	for await (const chunk of stdin) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks).toString("utf8");
};
const parseJson = (text) => {
	try {
		return JSON.parse(text);
	} catch {
		return;
	}
};
const run = async () => {
	let verdict = ALLOW;
	const note = (text) => {
		process.stderr.write(`${text}\n`);
	};
	try {
		const request = asRequest(parseJson(await readStdin()));
		if (request !== void 0) {
			let dirs;
			verdict = decideStop(request, {
				check: (projectDir) => {
					const checked = runCli(projectDir, process.env, [
						"bundles",
						"submit",
						"--check",
						"--format",
						"json"
					], 8e3);
					if (checked === void 0) return void 0;
					const rows = readOutcomes(parseJson(checked.stdout), note);
					if (rows === void 0 || rows.length === 0) return rows;
					const context = runCli(projectDir, process.env, [
						"context",
						"--format",
						"json"
					], 5e3);
					dirs = fileFromEnvelope(context === void 0 ? void 0 : parseJson(context.stdout), projectDir);
					return rows;
				},
				checkoutDir: (_projectDir, checkout) => dirs?.(checkout),
				readFile: readFileBytes,
				state: fileState(defaultStateDir(process.env)),
				note
			});
		}
	} catch {
		note("okfit: the stop reminder failed unexpectedly; allowing the stop.");
	}
	stdout.write(`${JSON.stringify(verdict)}\n`);
};
/** True when this module is the script node was started on, not merely imported (by a test). */
const isEntry = () => {
	const entry = process.argv[1];
	if (entry === void 0) return false;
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
export { decideStop, defaultStateDir, fileFromEnvelope, fileState, readOutcomes, safeSessionFile };
