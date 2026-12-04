import { dirname, join, sep } from "node:path";
import { Effect, FileSystem, Option } from "effect";
import { isAbsence } from "../config/boundary.js";
import { markerLines } from "../settle/checkout.js";
import type { ConflictedPath } from "./inflight.js";

/**
 * Whether a path the record lists is one settle could have written: a plain checkout-relative POSIX path (not empty,
 * not absolute, no empty or `..` segment, no NUL). A backslash or a line break is an ordinary byte of a file name
 * where git paths come from. The record is a file in the git directory, so anything else is never read.
 */
const isPlainPath = (path: string): boolean =>
	path !== "" &&
	!path.startsWith("/") &&
	!path.includes("\0") &&
	path.split("/").every((segment) => segment !== "" && segment !== "..");

/**
 * Whether a listed path still holds the conflict settle wrote there: a regular file inside the checkout (its directory
 * resolves under the checkout's real path, and the file itself is no link) with more marker lines than its
 * `baseline`. Gone, or not a regular file any more, is resolved: no file holds the markers. A file that cannot be read,
 * or whose directory leads out of the checkout, counts as unresolved, since nothing shows it is resolved.
 */
const stillConflicted = (dir: string, root: string, item: ConflictedPath) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const file = join(dir, item.path);
		const parent = yield* fs.realPath(dirname(file)).pipe(
			Effect.map(Option.some),
			Effect.catchIf(isAbsence, () => Effect.succeed(Option.none<string>())),
		);
		if (Option.isNone(parent)) return false;
		if (parent.value !== root && !parent.value.startsWith(`${root}${sep}`)) return true;
		const info = yield* fs.lstat(file).pipe(
			Effect.map((found) => found.type),
			Effect.catchIf(isAbsence, () => Effect.succeed("Absent" as const)),
		);
		// Only a regular file is read: a FIFO or a device the record points at would block or never end.
		if (info !== "File") return false;
		const bytes = yield* fs.readFile(file);
		return markerLines(new TextDecoder().decode(bytes)) > item.baseline;
	}).pipe(Effect.orElseSucceed(() => true));

/**
 * The record's conflicted paths read against the checkout: `unresolved`, the listed paths that still hold more marker
 * lines than their baseline (in their order: the list as it should be written back), and `changed`, whether that list
 * is shorter than the one read. A path that is not a plain checkout-relative path is dropped unread.
 *
 * @internal
 */
export const readConflicted = (dir: string, listed: ReadonlyArray<ConflictedPath>) =>
	Effect.gen(function* () {
		const plain = listed.filter((item) => isPlainPath(item.path));
		if (plain.length === 0) return { unresolved: plain, changed: listed.length > 0 };
		const fs = yield* FileSystem.FileSystem;
		// The checkout's real path, once: every listed file's directory must resolve under it. Unresolvable, nothing is
		// shown resolved.
		const root = yield* fs.realPath(dir).pipe(Effect.orElseSucceed(() => undefined));
		const unresolved =
			root === undefined ? plain : yield* Effect.filter(plain, (item) => stillConflicted(dir, root, item));
		return { unresolved, changed: unresolved.length !== listed.length };
	});
