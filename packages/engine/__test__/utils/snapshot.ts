import { Effect, FileSystem, Path } from "effect";
import { Digest } from "effect/crypto";

/** One file of a {@link snapshotTree}: its size and the SHA-256 of its bytes. */
export interface FileFingerprint {
	readonly size: number;
	readonly hash: string;
}

/**
 * Every file under `root` (relative posix path to size and content hash), directories left out. Two snapshots of one
 * tree are `deepStrictEqual` exactly when no file was added, removed, resized or rewritten between them. An absent
 * `root` is an empty snapshot.
 */
export const snapshotTree = (
	root: string,
): Effect.Effect<Readonly<Record<string, FileFingerprint>>, never, FileSystem.FileSystem | Path.Path | Digest.Digest> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const digest = yield* Digest.Digest;
		const entries = yield* fs.readDirectory(root, { recursive: true });
		const out: Record<string, FileFingerprint> = {};
		for (const entry of [...entries].sort()) {
			const full = path.join(root, entry);
			if ((yield* fs.stat(full)).type !== "File") continue;
			const bytes = yield* fs.readFile(full);
			out[entry.split(path.sep).join("/")] = {
				size: bytes.byteLength,
				hash: yield* digest.digestHex(Digest.sha256, bytes),
			};
		}
		return out;
	}).pipe(
		Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed({})),
		Effect.orDie,
	);
