import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { stdin, stdout } from "node:process";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
// src/guard/roots.ts
/** A plain object (not an array, not null). */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
// src/guard/cache.ts
const TTL_MS = 6e4;
const isStringArray = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");
const isEnvelope = (value) => isRecord(value) && typeof value.projectRoot === "string" && typeof value.cliVersion === "string" && isStringArray(value.configFiles) && Array.isArray(value.roots) && value.roots.every((root) => isRecord(root) && typeof root.path === "string" && (root.kind === "checkout" || root.kind === "bundle") && typeof root.name === "string" && typeof root.where === "string");
const isStored = (value) => isRecord(value) && value.version === 1 && typeof value.at === "number" && (value.envelope === null || isEnvelope(value.envelope)) && Array.isArray(value.stamps) && value.stamps.every((stamp) => isRecord(stamp) && typeof stamp.path === "string" && (stamp.mtimeMs === null || typeof stamp.mtimeMs === "number"));
const mtimeOf = (path, link = false) => {
	try {
		return (link ? lstatSync(path) : statSync(path)).mtimeMs;
	} catch {
		return null;
	}
};
const isFresh = (stored, now) => {
	if (stored.stamps.length === 0) return false;
	if (!stored.stamps.every((stamp) => mtimeOf(stamp.path, stamp.link === true) === stamp.mtimeMs)) return false;
	return !(stored.envelope === null || stored.envelope.configFiles.length === 0) || now >= stored.at && now - stored.at < TTL_MS;
};
const fileFor = (cacheDir, projectDir) => join(cacheDir, `${createHash("sha256").update(projectDir).digest("hex").slice(0, 32)}.json`);
const ownerOnly = (path, wantDirectory) => {
	try {
		const info = lstatSync(path);
		if (wantDirectory ? !info.isDirectory() : !info.isFile()) return false;
		if (typeof process.getuid !== "function") return true;
		return info.uid === process.getuid() && (info.mode & 63) === 0;
	} catch {
		return false;
	}
};
const readCached = (file) => {
	if (!ownerOnly(file, false)) return void 0;
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		return isStored(parsed) ? parsed : void 0;
	} catch {
		return;
	}
};
/** The stored snapshot for a project when it is present and still valid, else `undefined`. Never runs the CLI and never writes. */
const cachedSnapshot = (projectDir, cacheDir, now = Date.now()) => {
	if (!ownerOnly(cacheDir, true)) return void 0;
	const cached = readCached(fileFor(cacheDir, projectDir));
	if (cached === void 0 || cached.envelope === null || !isFresh(cached, now)) return void 0;
	return {
		version: 1,
		envelope: cached.envelope,
		stamps: cached.stamps,
		at: cached.at
	};
};
const defaultCacheDir = () => {
	let who;
	try {
		const info = userInfo();
		who = info.uid >= 0 ? String(info.uid) : info.username;
	} catch {
		who = process.env.USER ?? process.env.USERNAME ?? "user";
	}
	return join(tmpdir(), `okfit-guard-${who}`);
};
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
/** Whether `inside` (a `path.relative` result) names something strictly beneath its base. */
const isBeneath = (inside) => inside !== "" && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
/**
* The bytes of `file` (checkout-relative) when it is a regular file, not a link, of at most 2 MiB, whose real path lies
* inside the checkout's real path; otherwise `undefined`. Never follows a link out and never opens a FIFO or device.
*/
const readContained = (dir, file) => {
	try {
		const absolute = resolve(dir, file);
		if (!isBeneath(relative(dir, absolute))) return void 0;
		const info = lstatSync(absolute);
		if (!info.isFile() || info.size > 2097152) return void 0;
		if (!isBeneath(relative(realpathSync(dir), realpathSync(absolute)))) return void 0;
		return readFileSync(absolute);
	} catch {
		return;
	}
};
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
/**
* A digest of what a submit would send: the sorted `checkout:path` lines, each followed by the sha256 of that file's
* content when `read` returns it. A path `read` declines (unreadable, a link, not a regular file, too big, outside the
* checkout) and a checkout with no directory keep their line and contribute no content hash.
*/
const fingerprint = (items, projectDir, read = readContained) => {
	const lines = items.flatMap((item) => {
		const dir = item.path === void 0 ? void 0 : resolve(projectDir, item.path);
		return item.paths.map((path) => {
			const line = JSON.stringify([item.checkout, path]);
			const bytes = dir === void 0 ? void 0 : read(dir, path);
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
		if (deps.mayHaveEdits?.(request.project_dir) === false) return ALLOW;
		const pending = deps.check(request.project_dir);
		if (pending === void 0) {
			deps.note("okfit: could not ask the okfit CLI what a submit would send; not reminding.");
			return ALLOW;
		}
		const rows = pending.filter((row) => row.paths.length > 0);
		if (rows.length === 0) return ALLOW;
		const current = fingerprint(rows, request.project_dir, deps.read);
		if (deps.state.read(request.session_id) === current) return ALLOW;
		try {
			deps.state.write(request.session_id, current);
		} catch {
			deps.note("okfit: could not record the stop reminder; not reminding about unsubmitted edits.");
			return ALLOW;
		}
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
/** Outcomes that need no word on stderr: a candidate that is simply not one, or a repository with no `[contribute]`. */
const QUIET_REFUSALS = /* @__PURE__ */ new Set([
	"no-contribute",
	"read-only",
	"unmanaged",
	"not-present"
]);
const NOTED = /* @__PURE__ */ new Set([
	"refused",
	"conflict",
	"invalid",
	"failed"
]);
/**
* The would-submit rows of a `okfit bundles submit --check --format json` document. In check mode a would-submit
* outcome is `submitted` with no `pr` and no `branch`; a conflict, invalid tree, failure or a real refusal is noted and
* skipped; every other outcome has nothing to remind about. `undefined` for anything that is not the document (an
* error envelope included).
*/
const readOutcomes = (value, note) => {
	if (!isRecord(value) || value.schema !== CHECK_SCHEMA || !Array.isArray(value.outcomes)) return void 0;
	const rows = [];
	for (const entry of value.outcomes) {
		if (!isRecord(entry) || typeof entry.checkout !== "string" || typeof entry.outcome !== "string") continue;
		if (NOTED.has(entry.outcome)) {
			if (!(entry.outcome === "refused" && typeof entry.code === "string" && QUIET_REFUSALS.has(entry.code))) note(`okfit: ${entry.checkout} is ${entry.outcome} for a submit check; not reminding about it.`);
			continue;
		}
		if (entry.outcome !== "submitted" || entry.pr !== void 0 || entry.branch !== void 0) continue;
		const paths = Array.isArray(entry.paths) ? entry.paths.filter((p) => typeof p === "string") : [];
		rows.push({
			checkout: entry.checkout,
			...typeof entry.path === "string" ? { path: entry.path } : {},
			paths
		});
	}
	return rows;
};
/** The state file of a session: its id flattened to a safe name, plus a short hash of the raw id so two ids never share one. */
const safeSessionFile = (dir, sessionId) => {
	const name = sessionId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
	const tag = createHash("sha256").update(sessionId).digest("hex").slice(0, 12);
	return join(dir, `${name === "" ? "_" : name}-${tag}.json`);
};
const STALE_MS = 2592e6;
/** Removes state files nobody has touched in 30 days. Best effort. */
const prune = (dir) => {
	try {
		const cutoff = Date.now() - STALE_MS;
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".json")) continue;
			try {
				const file = join(dir, name);
				if (statSync(file).mtimeMs < cutoff) unlinkSync(file);
			} catch {}
		}
	} catch {}
};
/** Session state in files under `dir`, one per session, written owner-only (exclusively, then renamed into place). */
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
		const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
		writeFileSync(temp, JSON.stringify({ fingerprint: value }), {
			mode: 384,
			flag: "wx"
		});
		renameSync(temp, file);
		prune(dir);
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
		if (request !== void 0) verdict = decideStop(request, {
			mayHaveEdits: (projectDir) => {
				return cachedSnapshot(projectDir, defaultCacheDir())?.envelope.writableCheckouts !== 0;
			},
			check: (projectDir) => {
				const checked = runCli(projectDir, process.env, [
					"bundles",
					"submit",
					"--check",
					"--format",
					"json"
				], 1e4);
				return checked === void 0 ? void 0 : readOutcomes(parseJson(checked.stdout), note);
			},
			state: fileState(defaultStateDir(process.env)),
			note
		});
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
export { decideStop, defaultStateDir, fileState, readOutcomes, safeSessionFile };
