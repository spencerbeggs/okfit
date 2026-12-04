import { spawn } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
// src/guard/roots.ts
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
// src/guard/cache.ts
const resolveCli = (projectDir, env) => {
	const override = env.OKFIT_CLI_CMD;
	if (override !== void 0 && override !== "") {
		const words = override.split(/\s+/).filter((word) => word !== "");
		return words.length === 0 ? void 0 : words;
	}
	const local = join(projectDir, "node_modules", ".bin", "okfit");
	return [existsSync(local) ? local : "okfit"];
};
// src/stop/record.ts
const isTopic = (text) => text.length <= 60 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(text);
const CHECKOUT_NAME = /^[a-z][a-z0-9-]{1,31}$/;
const MAX_RECORD_BYTES = 1048576;
const readRegular = (file, cap) => {
	try {
		const info = lstatSync(file);
		if (!info.isFile() || info.size > cap) return void 0;
		return readFileSync(file, "utf8");
	} catch {
		return;
	}
};
const gitDirOf = (dir) => {
	try {
		const dot = join(dir, ".git");
		const info = lstatSync(dot);
		if (info.isDirectory()) return dot;
		if (!info.isFile()) return void 0;
		const text = readRegular(dot, 4096);
		const named = text === void 0 ? void 0 : /^gitdir: ([^\r\n]+)/.exec(text)?.[1];
		return named === void 0 ? void 0 : resolve(dir, named);
	} catch {
		return;
	}
};
const readRecord = (dir) => {
	const gitDir = gitDirOf(dir);
	if (gitDir === void 0) return void 0;
	const text = readRegular(join(gitDir, "okfit-submit.json"), MAX_RECORD_BYTES);
	if (text === void 0) return void 0;
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return;
	}
	return isRecord(parsed) && Array.isArray(parsed.entries) ? parsed : void 0;
};
const hasInFlight = (dir) => {
	const parsed = readRecord(dir);
	return parsed !== void 0 && (parsed.entries.length > 0 || Array.isArray(parsed.retired) && parsed.retired.length > 0);
};
// src/settle-monitor/lines.ts
const MAX_ROWS = 200;
const MAX_OUTCOMES = 1e3;
const MAX_ENTRIES = 1e3;
const isPr = (value) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const settleCommand = (checkout) => `run okfit bundles settle ${checkout}`;
const NEXT = /* @__PURE__ */ new Set([
	"submit",
	"drop",
	"settle",
	"none"
]);
const nextOf = (value) => NEXT.has(value) ? value : "settle";
const resolutionStep = (next, topic, checkout) => next === "submit" ? `resolve it, then run okfit bundles submit ${checkout} --topic ${topic} --title "<text>"` : next === "drop" ? `a submit cannot fix it: run okfit bundles settle ${checkout} --drop ${topic}` : settleCommand(checkout);
const FOREGROUND = {
	land: (topic, checkout, pr) => `okfit: the pull request for ${topic} in ${checkout} merged (#${pr}); ${settleCommand(checkout)}`,
	withdraw: (topic, checkout, pr) => `okfit: the pull request for ${topic} in ${checkout} was closed (#${pr}); ${settleCommand(checkout)}`,
	resolve: (topic, checkout, pr) => `okfit: the pull request for ${topic} in ${checkout} (#${pr}) conflicts with the followed branch; ${settleCommand(checkout)}`,
	sign: (topic, checkout, pr) => `okfit: the repair for ${topic} in ${checkout} (#${pr}) needs a signature okfit cannot make in the background; ${settleCommand(checkout)}`,
	finish: (topic, checkout, pr) => `okfit: an earlier update's checkout move for ${topic} in ${checkout} (#${pr}) is unfinished; ${settleCommand(checkout)}`
};
const isForegroundAction = (value) => typeof value === "string" && Object.hasOwn(FOREGROUND, value);
const verdictOf = (checkout, row) => {
	if (!isRecord(row) || typeof row.status !== "string" || typeof row.topic !== "string" || !isTopic(row.topic)) return;
	const topic = row.topic;
	const quiet = (state) => ({
		topic,
		verdict: {
			state,
			line: void 0
		}
	});
	if (row.status === "failed") return {
		topic,
		verdict: {
			state: "failed",
			line: `okfit: okfit could not settle ${topic} in ${checkout}; ${settleCommand(checkout)}`
		}
	};
	if (!isPr(row.pr)) return void 0;
	const pr = row.pr;
	const state = (kind) => `${kind}:${pr}`;
	switch (row.status) {
		case "needs-foreground": return isForegroundAction(row.action) ? {
			topic,
			verdict: {
				state: state(`needs-foreground:${row.action}`),
				line: FOREGROUND[row.action](topic, checkout, pr)
			}
		} : quiet(state("needs-foreground"));
		case "repaired": return {
			topic,
			verdict: {
				state: state("repaired"),
				line: `okfit: okfit rebuilt the pull request for ${topic} in ${checkout} (#${pr}) on the followed branch and pushed it`
			}
		};
		case "needs-resolution": {
			const next = nextOf(row.next);
			return {
				topic,
				verdict: {
					state: state(`needs-resolution:${next}`),
					line: `okfit: the pull request for ${topic} in ${checkout} (#${pr}) needs your resolution; ${resolutionStep(next, topic, checkout)}`
				}
			};
		}
		case "waiting": return row.on === "approval" ? {
			topic,
			verdict: {
				state: state("waiting:approval"),
				line: `okfit: the pull request for ${topic} in ${checkout} (#${pr}) is waiting for a review`
			}
		} : quiet(state("waiting"));
		case "requeued":
		case "landed":
		case "withdrawn":
		case "dropped": return quiet(state(row.status));
		default: return;
	}
};
const linesFor = (previous, reports, allowed) => {
	const lines = [];
	const next = /* @__PURE__ */ new Map();
	for (const report of reports.slice(0, MAX_ROWS)) {
		if (!isRecord(report) || report.status !== "settled" || !Array.isArray(report.outcomes)) continue;
		const checkout = report.checkout;
		if (typeof checkout !== "string" || !CHECKOUT_NAME.test(checkout) || !allowed.has(checkout)) continue;
		for (const row of report.outcomes.slice(0, MAX_OUTCOMES)) {
			if (next.size >= MAX_ENTRIES) break;
			const found = verdictOf(checkout, row);
			if (found === void 0) continue;
			const key = `${checkout}/${found.topic}`;
			next.set(key, found.verdict.state);
			if (found.verdict.line !== void 0 && previous.get(key) !== found.verdict.state) lines.push(found.verdict.line);
		}
	}
	return {
		lines,
		next
	};
};
// src/settle-monitor/main.ts
const DEFAULT_IDLE_MS = 6e4;
const DEFAULT_POLL_MS = 6e4;
const DEFAULT_CALL_MS = 12e4;
const MAX_BACKOFF_MS = 3e5;
const GRACE_MS = 1e3;
const MAX_OUTPUT_BYTES = 1e6;
const SETTLE_SCHEMA = "okfit.bundles.settle/1";
const millis = (value, fallback) => value !== void 0 && /^[1-9][0-9]{0,8}$/.test(value) ? Number(value) : fallback;
const waitAfter = (pollMs, failures) => failures <= 0 ? pollMs : Math.min(pollMs * 2 ** Math.min(failures, 30), Math.max(MAX_BACKOFF_MS, pollMs));
const runBounded = (command, args, cwd, env, limitMs, stop) => new Promise((done) => {
	const [program, ...lead] = command;
	if (program === void 0 || stop.aborted) return done(void 0);
	let child;
	try {
		child = spawn(program, [...lead, ...args], {
			cwd,
			env,
			stdio: [
				"ignore",
				"pipe",
				"ignore"
			],
			detached: true
		});
	} catch {
		return done(void 0);
	}
	const chunks = [];
	let size = 0;
	let failed = false;
	let settled = false;
	const timers = [];
	const signalGroup = (signal) => {
		try {
			if (child.pid !== void 0) process.kill(-child.pid, signal);
		} catch {
			try {
				child.kill(signal);
			} catch {}
		}
	};
	const finish = (result) => {
		if (settled) return;
		settled = true;
		for (const timer of timers) clearTimeout(timer);
		stop.removeEventListener("abort", terminate);
		done(failed ? void 0 : result);
	};
	function terminate() {
		failed = true;
		signalGroup("SIGTERM");
		timers.push(setTimeout(() => {
			signalGroup("SIGKILL");
			timers.push(setTimeout(() => {
				child.stdout?.destroy();
				finish(void 0);
			}, GRACE_MS));
		}, GRACE_MS));
	}
	timers.push(setTimeout(terminate, limitMs));
	stop.addEventListener("abort", terminate, { once: true });
	child.stdout?.on("data", (chunk) => {
		size += chunk.length;
		if (size > MAX_OUTPUT_BYTES) {
			if (!failed) terminate();
			return;
		}
		chunks.push(chunk);
	});
	child.on("error", () => {
		failed = true;
		finish(void 0);
	});
	child.on("close", (code) => finish({
		status: code ?? -1,
		stdout: Buffer.concat(chunks).toString("utf8")
	}));
});
const parse = (text) => {
	try {
		return JSON.parse(text);
	} catch {
		return;
	}
};
const checkoutsOf = (document, fallbackRoot) => {
	if (!isRecord(document) || !Array.isArray(document.checkouts)) return [];
	const root = typeof document.project_root === "string" && isAbsolute(document.project_root) ? document.project_root : fallbackRoot;
	const found = [];
	for (const entry of document.checkouts.slice(0, 200)) if (isRecord(entry) && entry.managed === true && entry.state === "present" && entry.access === "read-write" && typeof entry.name === "string" && CHECKOUT_NAME.test(entry.name) && typeof entry.path === "string" && entry.path !== "") found.push({
		name: entry.name,
		dir: resolve(root, entry.path)
	});
	return found;
};
const settleReports = (ran) => {
	if (ran === void 0 || ran.status !== 0 && ran.status !== 1 && ran.status !== 64) return void 0;
	const document = parse(ran.stdout);
	return isRecord(document) && document.schema === SETTLE_SCHEMA && Array.isArray(document.checkouts) ? document.checkouts : void 0;
};
const sleep = (ms, stop) => new Promise((done) => {
	if (stop.aborted) return done();
	const finish = () => {
		clearTimeout(timer);
		stop.removeEventListener("abort", finish);
		done();
	};
	const timer = setTimeout(finish, ms);
	stop.addEventListener("abort", finish, { once: true });
});
const monitor = async (options) => {
	const { projectDir, env, emit, stop } = options;
	const idleMs = millis(env.OKFIT_SETTLE_IDLE_MS, DEFAULT_IDLE_MS);
	const pollMs = millis(env.OKFIT_SETTLE_POLL_MS, DEFAULT_POLL_MS);
	const callMs = millis(env.OKFIT_SETTLE_CALL_MS, DEFAULT_CALL_MS);
	let previous = /* @__PURE__ */ new Map();
	let failures = 0;
	for (let tick = 1; !stop.aborted; tick++) {
		let wait = idleMs;
		const cli = resolveCli(projectDir, env);
		if (cli !== void 0) {
			const context = await runBounded(cli, [
				"context",
				"--format",
				"json"
			], projectDir, env, Math.min(callMs, 3e4), stop);
			const document = context?.status === 0 ? parse(context.stdout) : void 0;
			const checkouts = isRecord(document) ? checkoutsOf(document, projectDir) : void 0;
			if (stop.aborted) return;
			if (checkouts === void 0) {
				failures++;
				wait = waitAfter(idleMs, failures);
			} else if (checkouts.some((checkout) => hasInFlight(checkout.dir))) {
				const ran = await runBounded(cli, [
					"bundles",
					"settle",
					"--remote-only",
					"--format",
					"json"
				], projectDir, env, callMs, stop);
				const reports = stop.aborted ? void 0 : settleReports(ran);
				if (reports === void 0) {
					if (!stop.aborted) failures++;
				} else {
					failures = 0;
					const found = linesFor(previous, reports, new Set(checkouts.map((checkout) => checkout.name)));
					previous = found.next;
					for (const line of found.lines) emit(line);
				}
				wait = waitAfter(pollMs, failures);
			} else {
				previous = /* @__PURE__ */ new Map();
				failures = 0;
			}
		}
		if (options.maxTicks !== void 0 && tick >= options.maxTicks) return;
		await sleep(wait, stop);
	}
};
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
	const controller = new AbortController();
	const quit = () => controller.abort();
	process.on("SIGTERM", quit);
	process.on("SIGINT", quit);
	process.on("SIGHUP", quit);
	process.stdout.on("error", quit);
	const ticks = millis(process.env.PLUGINFINITY_MONITOR_MAX_TICKS, 0);
	try {
		await monitor({
			projectDir: process.cwd(),
			env: process.env,
			emit: (line) => {
				process.stdout.write(`${line}\n`);
			},
			stop: controller.signal,
			...ticks > 0 ? { maxTicks: ticks } : {}
		});
	} catch {}
	process.exitCode = 0;
}
export { checkoutsOf, millis, monitor, settleReports, waitAfter };
