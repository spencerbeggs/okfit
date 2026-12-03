import { AtomicFile } from "@effected/files";
import { Git as GitService } from "@effected/git";
import { Effect, FileSystem, Path } from "effect";
import { localConfigPath } from "../config/local.js";
import { detectNewline } from "../verify/locate.js";
import { PROJECT_CONFIG_NAMES } from "./scaffold.js";

/**
 * The comment written above the patterns {@link ensureLocalConfigIgnored} adds.
 *
 * @public
 */
export const LOCAL_CONFIG_IGNORE_COMMENT = "# okfit: local config overrides, never committed";

/**
 * The three local override names, root-anchored, one per `.gitignore` line: the `.local.toml` sibling of each
 * project config name (`localConfigPath`).
 *
 * @public
 */
export const LOCAL_CONFIG_IGNORE_PATTERNS: ReadonlyArray<string> = PROJECT_CONFIG_NAMES.map(
	(name) => `/${localConfigPath(name)}`,
);

/**
 * What the `.gitignore` step of `init` did. `created` and `updated` wrote `path` and name the patterns they `added`;
 * `unchanged` found every name already ignored; `skipped` wrote nothing and says why in `reason` (a link, a
 * directory or an unreadable file at `path`).
 *
 * @public
 */
export interface GitignoreStep {
	readonly outcome: "created" | "updated" | "unchanged" | "skipped";
	/** Absolute path of the project's `.gitignore`. */
	readonly path: string;
	/** The patterns this step appended, in order. */
	readonly added: ReadonlyArray<string>;
	/** Why the step was skipped; present only when `outcome` is `skipped`. */
	readonly reason?: string;
}

/** A line ignores `name` when, with a leading BOM (first line only), whitespace and a leading slash removed, it equals it. Comments and negations never do. */
const ignoresName = (line: string, name: string): boolean =>
	line
		.replace(/^\uFEFF/, "")
		.trim()
		.replace(/^\//, "") === name;

/**
 * The text to append to `existing` (`undefined` when the file is absent) so every local name is ignored, and the
 * patterns it adds. Appends only: the existing text is never rewritten (a leading BOM stays, and is ignored only
 * when matching), the file's own line ending is used, and a missing final newline is supplied before the block.
 * A `!` negation line never counts as ignoring a name, so init re-ignores the local file even if an earlier line
 * un-ignored it, because the file must never be committed. Pure.
 *
 * @internal
 */
export const planGitignore = (
	existing: string | undefined,
	patterns: ReadonlyArray<string> = LOCAL_CONFIG_IGNORE_PATTERNS,
): { readonly append: string; readonly added: ReadonlyArray<string> } => {
	const lines = (existing ?? "").split(/\r?\n/);
	const added = patterns.filter((pattern) => !lines.some((line) => ignoresName(line, pattern.slice(1))));
	if (added.length === 0) return { append: "", added };
	const eol = detectNewline(existing ?? "");
	const text = existing ?? "";
	const lead = text === "" ? "" : text.endsWith("\n") ? eol : `${eol}${eol}`;
	return { append: `${lead}${[LOCAL_CONFIG_IGNORE_COMMENT, ...added].join(eol)}${eol}`, added };
};

/**
 * `init`'s `.gitignore` step: make sure the `.gitignore` at `projectRoot` ignores the local config override files.
 * Creates the file when absent, appends only the missing patterns otherwise, and writes nothing when none is
 * missing. A `.gitignore` that is a symbolic link, a directory or anything but a regular file is not written
 * through, and any file-system failure (permission, read-only) is not fatal: the step is `skipped` with a reason. The write is `AtomicFile.write` with `links: "replace"`, so a link
 * that appears after the check replaces nothing it points to.
 *
 * @public
 */
export const ensureLocalConfigIgnored = Effect.fn("okfit/init/ensureLocalConfigIgnored")(function* (
	projectRoot: string,
) {
	return yield* ensurePatternsIgnored(projectRoot, LOCAL_CONFIG_IGNORE_PATTERNS);
});

const ensurePatternsIgnored = Effect.fn("okfit/init/ensurePatternsIgnored")(function* (
	projectRoot: string,
	patterns: ReadonlyArray<string>,
) {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const target = path.join(projectRoot, ".gitignore");
	const skipped = (reason: string): GitignoreStep => ({ outcome: "skipped", path: target, added: [], reason });

	const info = yield* fs.lstat(target).pipe(
		Effect.map((found) => found.type),
		Effect.catchTag("PlatformError", (error) =>
			Effect.succeed(error.reason._tag === "NotFound" ? ("Absent" as const) : ("Unreadable" as const)),
		),
	);
	if (info === "Unreadable") return skipped(".gitignore could not be inspected");
	if (info === "SymbolicLink") return skipped(".gitignore is a symbolic link, not written through");
	if (info === "Directory") return skipped(".gitignore is a directory");
	if (info !== "Absent" && info !== "File") return skipped(".gitignore is not a regular file");

	const existing =
		info === "Absent"
			? undefined
			: // `AtomicFile.readText` keeps a leading BOM in `text`, so the write below gives it back.
				yield* AtomicFile.readText(target).pipe(
					Effect.map(({ text }) => text),
					Effect.catchTag("AtomicFileReadError", () => Effect.succeed(null)),
				);
	if (existing === null) return skipped(".gitignore could not be read");

	const { append, added } = planGitignore(existing, patterns);
	if (added.length === 0) return { outcome: "unchanged", path: target, added } satisfies GitignoreStep;
	const written = yield* AtomicFile.write(target, `${existing ?? ""}${append}`, { links: "replace" }).pipe(
		Effect.as(true),
		Effect.catchTag("AtomicFileWriteError", () => Effect.succeed(false)),
	);
	if (!written) return skipped(".gitignore could not be written");
	return { outcome: existing === undefined ? "created" : "updated", path: target, added } satisfies GitignoreStep;
});

/**
 * `bundles add --local`'s ignore step: make sure THIS local config file is ignored by the project's repository, however it
 * is named (`--config x/custom.toml` puts it at `x/custom.local.toml`, which the three standard names do not cover). It
 * asks git what is ignored beside the file; when the file is not, its project-relative path is added to the project's
 * `.gitignore` as an anchored entry (`/x/custom.local.toml`), once; a standard name (`okfit.local.toml`,
 * `.okfit.local.toml`, `.config/okfit.local.toml`) gets the three standard entries, as `init` writes them. Outside a git repository it does nothing and creates
 * no `.gitignore`; a file outside the project root is `skipped`.
 *
 * @public
 */
export const ensureConfigFileIgnored = Effect.fn("okfit/init/ensureConfigFileIgnored")(function* (
	projectRoot: string,
	file: string,
) {
	const git = yield* GitService;
	const path = yield* Path.Path;
	const target = path.join(projectRoot, ".gitignore");
	const relative = path.relative(projectRoot, file).split(path.sep).join("/");
	if (relative === "" || relative.startsWith("../") || path.isAbsolute(relative)) {
		return {
			outcome: "skipped",
			path: target,
			added: [],
			reason: "the local config is outside the project",
		} satisfies GitignoreStep;
	}
	const listed = yield* git.ignoredFiles(path.dirname(file), { relative: true, directory: true }).pipe(
		Effect.map((entries) => ({ entries }) as const),
		Effect.catchTag("NotARepositoryError", () => Effect.succeed(undefined)),
		Effect.catchTag("GitCommandError", () => Effect.succeed(null)),
	);
	if (listed === undefined) return { outcome: "unchanged", path: target, added: [] } satisfies GitignoreStep;
	if (listed === null) {
		return {
			outcome: "skipped",
			path: target,
			added: [],
			reason: "git could not be asked what is ignored",
		} satisfies GitignoreStep;
	}
	// A standard local file name: exactly what `init` does, all three standard entries (each only if missing).
	if (LOCAL_CONFIG_IGNORE_PATTERNS.includes(`/${relative}`)) return yield* ensureLocalConfigIgnored(projectRoot);
	const base = path.basename(file);
	if (listed.entries.some((entry) => entry === base || (entry.endsWith("/") && base.startsWith(entry)))) {
		return { outcome: "unchanged", path: target, added: [] } satisfies GitignoreStep;
	}
	return yield* ensurePatternsIgnored(projectRoot, [`/${relative}`]);
});
