import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";

/**
 * A SHA-256 over every entry under `dir`: each relative path, its kind and, for a file, its bytes, for a link, its
 * target string (a link is never followed, so what it points at is not part of the tree). A changed byte, an added or
 * removed file, a renamed one and a retargeted link all change the digest; it is what "a read-only bundle was not
 * touched" means to the read-only probe.
 */
export const treeDigest = (dir: string) =>
	Effect.sync(() => {
		const hash = createHash("sha256");
		for (const rel of readdirSync(dir, { recursive: true, encoding: "utf8" }).sort()) {
			const full = join(dir, rel);
			const info = lstatSync(full);
			const kind = info.isSymbolicLink() ? "Link" : info.isDirectory() ? "Directory" : info.isFile() ? "File" : "Other";
			hash.update(`${rel}\0${kind}\0`);
			if (kind === "File") hash.update(readFileSync(full));
			if (kind === "Link") hash.update(readlinkSync(full));
			hash.update("\0");
		}
		return hash.digest("hex");
	});
