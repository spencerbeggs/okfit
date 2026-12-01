import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

/** One checkout's would-submit row: its name and the checkout-relative paths a submit would send. */
export interface WouldSubmit {
	readonly checkout: string;
	readonly paths: ReadonlyArray<string>;
}

/** The bytes of a file, or `undefined` when it cannot be read. */
export const readFileBytes = (path: string): Buffer | undefined => {
	try {
		return readFileSync(path);
	} catch {
		return undefined;
	}
};

const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

/**
 * A digest of what a submit would send: the sorted `checkout:path` lines, each followed by the sha256 of that file's
 * content when it is readable. A path that leaves its checkout, a checkout with no known directory and an unreadable
 * file keep their line and contribute no content hash.
 */
export const fingerprint = (
	items: ReadonlyArray<WouldSubmit>,
	checkoutDir: (checkout: string) => string | undefined,
	readFile: (absolute: string) => Uint8Array | undefined,
): string => {
	const lines = items.flatMap((item) => {
		const dir = checkoutDir(item.checkout);
		return item.paths.map((path) => {
			const line = JSON.stringify([item.checkout, path]);
			if (dir === undefined) return line;
			const absolute = resolve(dir, path);
			const inside = relative(dir, absolute);
			if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) return line;
			const bytes = readFile(absolute);
			return bytes === undefined ? line : `${line} ${sha256(bytes)}`;
		});
	});
	return sha256(lines.sort().join("\n"));
};
