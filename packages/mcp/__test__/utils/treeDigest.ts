import { createHash } from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Path } from "effect";

/**
 * A SHA-256 over every entry under `dir`: each relative path, its kind and, for a file, its bytes. A changed byte, an
 * added or removed file and a renamed one all change the digest; it is what "a read-only bundle was not touched"
 * means to the read-only probe.
 */
export const treeDigest = (dir: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const hash = createHash("sha256");
		for (const rel of (yield* fs.readDirectory(dir, { recursive: true })).sort()) {
			const info = yield* fs.stat(path.join(dir, rel));
			hash.update(`${rel}\0${info.type}\0`);
			if (info.type === "File") hash.update(yield* fs.readFile(path.join(dir, rel)));
			hash.update("\0");
		}
		return hash.digest("hex");
	}).pipe(Effect.provide(NodeServices.layer), Effect.orDie);
