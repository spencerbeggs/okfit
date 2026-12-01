import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import type { Envelope } from "./roots.js";
import { readEnvelope } from "./roots.js";

export interface Snapshot {
	readonly version: 1;
	readonly envelope: Envelope;
	/** Each config file and each directory that holds one, with its mtime in ms, or null when absent. */
	readonly stamps: ReadonlyArray<{ readonly path: string; readonly mtimeMs: number | null }>;
}

export interface SnapshotDeps {
	readonly cacheDir: string;
	/** Runs `okfit context --format json` for the project; the parsed JSON, or undefined on any failure. */
	readonly context: () => unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isStringArray = (value: unknown): value is ReadonlyArray<string> =>
	Array.isArray(value) && value.every((item) => typeof item === "string");

const isEnvelope = (value: unknown): value is Envelope =>
	isRecord(value) &&
	typeof value.projectRoot === "string" &&
	typeof value.cliVersion === "string" &&
	isStringArray(value.configFiles) &&
	Array.isArray(value.roots) &&
	value.roots.every(
		(root) =>
			isRecord(root) &&
			typeof root.path === "string" &&
			(root.kind === "checkout" || root.kind === "bundle") &&
			typeof root.name === "string" &&
			typeof root.where === "string",
	);

const isSnapshot = (value: unknown): value is Snapshot =>
	isRecord(value) &&
	value.version === 1 &&
	isEnvelope(value.envelope) &&
	Array.isArray(value.stamps) &&
	value.stamps.every(
		(stamp) =>
			isRecord(stamp) &&
			typeof stamp.path === "string" &&
			(stamp.mtimeMs === null || typeof stamp.mtimeMs === "number"),
	);

const mtimeOf = (path: string): number | null => {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return null;
	}
};

const stampsFor = (envelope: Envelope): Snapshot["stamps"] => {
	const paths = new Set<string>();
	for (const file of envelope.configFiles) {
		paths.add(file);
		paths.add(dirname(file));
	}
	return [...paths].map((path) => ({ path, mtimeMs: mtimeOf(path) }));
};

const isFresh = (snapshot: Snapshot): boolean =>
	snapshot.stamps.every((stamp) => mtimeOf(stamp.path) === stamp.mtimeMs);

const fileFor = (cacheDir: string, projectDir: string): string =>
	join(cacheDir, `${createHash("sha256").update(projectDir).digest("hex").slice(0, 32)}.json`);

const readCached = (file: string): Snapshot | undefined => {
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		return isSnapshot(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
};

const store = (cacheDir: string, file: string, snapshot: Snapshot): void => {
	const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
		writeFileSync(temp, JSON.stringify(snapshot), { mode: 0o600 });
		renameSync(temp, file);
	} catch {
		try {
			rmSync(temp, { force: true });
		} catch {
			// nothing more to do: the cache is an optimisation
		}
	}
};

/** The current snapshot for a project, from the cache when it is still valid, else from the CLI (and stored). `undefined` when neither works. */
export const loadSnapshot = (projectDir: string, deps: SnapshotDeps): Snapshot | undefined => {
	const file = fileFor(deps.cacheDir, projectDir);
	const cached = readCached(file);
	if (cached !== undefined && isFresh(cached)) return cached;

	let envelope: Envelope | undefined;
	try {
		envelope = readEnvelope(deps.context());
	} catch {
		return undefined;
	}
	if (envelope === undefined) return undefined;
	const snapshot: Snapshot = { version: 1, envelope, stamps: stampsFor(envelope) };
	store(deps.cacheDir, file, snapshot);
	return snapshot;
};

export const defaultCacheDir = (): string => {
	let who: string;
	try {
		const info = userInfo();
		who = info.uid >= 0 ? String(info.uid) : info.username;
	} catch {
		who = process.env.USER ?? process.env.USERNAME ?? "user";
	}
	return join(tmpdir(), `okfit-guard-${who}`);
};

/** Resolves the CLI as the hooks do: $OKFIT_CLI_CMD (word-split), <projectDir>/node_modules/.bin/okfit, then `okfit` on PATH. */
export const runContext = (projectDir: string, env: NodeJS.ProcessEnv): unknown => {
	try {
		const override = env.OKFIT_CLI_CMD;
		let command: Array<string>;
		if (override !== undefined && override !== "") {
			command = override.split(/\s+/).filter((word) => word !== "");
		} else {
			const local = join(projectDir, "node_modules", ".bin", "okfit");
			command = [existsSync(local) ? local : "okfit"];
		}
		const [program, ...args] = command;
		if (program === undefined) return undefined;
		const out = execFileSync(program, [...args, "context", "--format", "json"], {
			cwd: projectDir,
			env,
			timeout: 8000,
			stdio: ["ignore", "pipe", "ignore"],
			encoding: "utf8",
		});
		return JSON.parse(out) as unknown;
	} catch {
		return undefined;
	}
};
