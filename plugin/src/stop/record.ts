import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { scanConflictMarkers } from "@effected/git/conflict-marker";
import { isRecord } from "../guard/roots.js";
import { isBeneath } from "./fingerprint.js";

/**
 * The in-flight record (`<git dir>/okfit-submit.json`, written by `okfit bundles submit` and settle) as the Stop
 * reminder reads it. Every string in the file is attacker-controllable, so this module keeps only what it can
 * validate: a topic in okfit's slug shape and plain relative paths. It never keeps a `reason`.
 */

/** okfit's topic slug shape, as `isTopic` in `packages/engine/src/submit/policy.ts`. */
export const isTopic = (text: string): boolean => text.length <= 60 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(text);

/** The shape of a checkout name okfit accepts; anything else is never put in a submit or settle command. */
export const CHECKOUT_NAME = /^[a-z][a-z0-9-]{1,31}$/;

/**
 * How many lines of `text` open or close a conflict: the `ours` and `theirs` marker lines of the kit's scan (git's own
 * rule, the one settle counts with). The `=======` line is also a Markdown heading underline, so it is not counted. The
 * kit's `conflict-marker` entry imports nothing, so it inlines into the hook bundle.
 */
const markerLines = (text: string): number =>
	scanConflictMarkers(text).filter((marker) => marker.kind === "ours" || marker.kind === "theirs").length;

const MAX_RECORD_BYTES = 1024 * 1024;
const MAX_MARKER_FILE_BYTES = 5 * 1024 * 1024;
const MAX_LISTED = 1000;

/** A needs-resolution entry: its topic and the checkout paths settle wrote conflict markers into. */
export interface PendingEntry {
	readonly topic: string;
	readonly conflictPaths: ReadonlyArray<string>;
}

/** What the Stop reminder needs of a record. */
export interface InFlightView {
	readonly entries: ReadonlyArray<PendingEntry>;
	/** Marker lines each conflicted path held before settle wrote into it (0 for a plain path). */
	readonly baselines: ReadonlyMap<string, number>;
	/** Whether an earlier update's checkout move is unfinished. */
	readonly retired: boolean;
}

/** A plain checkout-relative POSIX path: no empty, `.`-climbing or absolute form, no NUL. */
const isPlainPath = (path: string): boolean =>
	path !== "" &&
	!path.startsWith("/") &&
	!path.includes("\0") &&
	path.split("/").every((segment) => segment !== "" && segment !== "..");

/** The bytes of a regular file (never a link) of at most `cap` bytes, else `undefined`. */
const readRegular = (file: string, cap: number): string | undefined => {
	try {
		const info = lstatSync(file);
		if (!info.isFile() || info.size > cap) return undefined;
		return readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
};

/** The checkout's git directory: `.git` itself, or the directory a `.git` file (a submodule's) names. */
const gitDirOf = (dir: string): string | undefined => {
	try {
		const dot = join(dir, ".git");
		const info = lstatSync(dot);
		if (info.isDirectory()) return dot;
		if (!info.isFile()) return undefined;
		const text = readRegular(dot, 4096);
		const named = text === undefined ? undefined : /^gitdir: ([^\r\n]+)/.exec(text)?.[1];
		return named === undefined ? undefined : resolve(dir, named);
	} catch {
		return undefined;
	}
};

const validPaths = (value: unknown): ReadonlyArray<string> | undefined =>
	Array.isArray(value) && value.length <= MAX_LISTED && value.every((item) => typeof item === "string")
		? (value as ReadonlyArray<string>)
		: undefined;

/** The checkout's record as parsed JSON: an object holding an `entries` array; `undefined` when there is none or it is unreadable. */
const readRecord = (dir: string): Record<string, unknown> | undefined => {
	const gitDir = gitDirOf(dir);
	if (gitDir === undefined) return undefined;
	const text = readRegular(join(gitDir, "okfit-submit.json"), MAX_RECORD_BYTES);
	if (text === undefined) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	return isRecord(parsed) && Array.isArray(parsed.entries) ? parsed : undefined;
};

/**
 * Whether the checkout's record holds an entry in any state or a retired item: something settle has to look at. Reads
 * the record the way `readInFlight` does and keeps nothing of it.
 */
export const hasInFlight = (dir: string): boolean => {
	const parsed = readRecord(dir);
	return (
		parsed !== undefined &&
		((parsed.entries as ReadonlyArray<unknown>).length > 0 ||
			(Array.isArray(parsed.retired) && parsed.retired.length > 0))
	);
};

/** The checkout's record, reduced to what the reminder may use; `undefined` when there is none or it is unreadable. */
export const readInFlight = (dir: string): InFlightView | undefined => {
	const parsed = readRecord(dir);
	if (parsed === undefined) return undefined;
	const entries: Array<PendingEntry> = [];
	for (const item of (parsed.entries as ReadonlyArray<unknown>).slice(0, MAX_LISTED)) {
		if (!isRecord(item) || item.state !== "needs-resolution") continue;
		const conflictPaths = validPaths(item.conflictPaths);
		if (typeof item.topic !== "string" || !isTopic(item.topic) || conflictPaths === undefined) continue;
		entries.push({ topic: item.topic, conflictPaths });
	}
	const baselines = new Map<string, number>();
	if (Array.isArray(parsed.conflicted)) {
		for (const item of parsed.conflicted.slice(0, MAX_LISTED) as ReadonlyArray<unknown>) {
			if (typeof item === "string") baselines.set(item, 0);
			else if (isRecord(item) && typeof item.path === "string") {
				const baseline = item.baseline;
				if (typeof baseline === "number" && Number.isSafeInteger(baseline) && baseline >= 0) {
					baselines.set(item.path, baseline);
				}
			}
		}
	}
	return { entries, baselines, retired: Array.isArray(parsed.retired) && parsed.retired.length > 0 };
};

/**
 * How many marker lines the checkout-relative `path` holds: a count, `"gone"` when no file is there, or
 * `"unreadable"` when nothing shows it is clear (not a plain path, a link, not a regular file, over 5 MiB, or leading
 * out of the checkout's real path). Never follows a link out and never opens a FIFO or device.
 */
export const markerState = (dir: string, path: string): number | "gone" | "unreadable" => {
	if (!isPlainPath(path)) return "unreadable";
	try {
		const file = resolve(dir, path);
		if (!isBeneath(relative(dir, file))) return "unreadable";
		let info: ReturnType<typeof lstatSync>;
		try {
			info = lstatSync(file);
		} catch (error) {
			const code = (error as { code?: unknown }).code;
			return code === "ENOENT" || code === "ENOTDIR" ? "gone" : "unreadable";
		}
		if (!info.isFile() || info.size > MAX_MARKER_FILE_BYTES) return "unreadable";
		const root = realpathSync(dir);
		const parent = relative(root, realpathSync(dirname(file)));
		if (parent !== "" && !isBeneath(parent)) return "unreadable";
		const text = new TextDecoder().decode(readFileSync(file));
		return markerLines(text);
	} catch {
		return "unreadable";
	}
};

/** Whether a conflicted path counts as resolved: gone, or no more marker lines than its baseline. */
export const isClear = (state: number | "gone" | "unreadable", baseline: number): boolean =>
	state === "gone" || (state !== "unreadable" && state <= baseline);
