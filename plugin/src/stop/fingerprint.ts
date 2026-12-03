import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** One checkout's would-submit row: its name, its directory (project-relative, as the CLI prints it) and the paths a submit would send. */
export interface WouldSubmit {
	readonly checkout: string;
	/** The checkout's directory relative to the project root; absent from an older CLI. */
	readonly path?: string;
	/** Checkout-relative paths. */
	readonly paths: ReadonlyArray<string>;
}

/** The largest file whose content is hashed; a bigger one is counted by path alone. */
export const MAX_HASHED_BYTES = 2 * 1024 * 1024;

/** Whether `inside` (a `path.relative` result) names something strictly beneath its base. */
export const isBeneath = (inside: string): boolean =>
	inside !== "" && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);

/**
 * The bytes of `file` (checkout-relative) when it is a regular file, not a link, of at most 2 MiB, whose real path lies
 * inside the checkout's real path; otherwise `undefined`. Never follows a link out and never opens a FIFO or device.
 */
export const readContained = (dir: string, file: string): Buffer | undefined => {
	try {
		const absolute = resolve(dir, file);
		if (!isBeneath(relative(dir, absolute))) return undefined;
		const info = lstatSync(absolute);
		if (!info.isFile() || info.size > MAX_HASHED_BYTES) return undefined;
		if (!isBeneath(relative(realpathSync(dir), realpathSync(absolute)))) return undefined;
		return readFileSync(absolute);
	} catch {
		return undefined;
	}
};

const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

/**
 * A digest of what a submit would send: the sorted `checkout:path` lines, each followed by the sha256 of that file's
 * content when `read` returns it. A path `read` declines (unreadable, a link, not a regular file, too big, outside the
 * checkout) and a checkout with no directory keep their line and contribute no content hash. `extra` lines (the
 * marker state of a record's conflicted paths, say) are mixed in as they are.
 */
export const fingerprint = (
	items: ReadonlyArray<WouldSubmit>,
	projectDir: string,
	read: (dir: string, file: string) => Uint8Array | undefined = readContained,
	extra: ReadonlyArray<string> = [],
): string => {
	const lines = items.flatMap((item) => {
		const dir = item.path === undefined ? undefined : resolve(projectDir, item.path);
		return item.paths.map((path) => {
			const line = JSON.stringify([item.checkout, path]);
			const bytes = dir === undefined ? undefined : read(dir, path);
			return bytes === undefined ? line : `${line} ${sha256(bytes)}`;
		});
	});
	return sha256([...lines, ...extra.map((line) => JSON.stringify(line))].sort().join("\n"));
};
