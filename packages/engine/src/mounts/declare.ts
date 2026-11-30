import { AtomicFile } from "@effected/files";
import type { Git } from "@effected/git";
import { GitRemote } from "@effected/git";
import { Toml, TomlDocument } from "@effected/toml";
import type { Access } from "@okfit/core";
import { OkfitConfig, Reference } from "@okfit/core";
import type { PlatformError } from "effect";
import { Duration, Effect, Equal, FileSystem, Option, Path, Result, Runtime, Schedule, Schema } from "effect";
import type { ResolvedProjectConfig } from "../config/resolve.js";
import { resolveBundleSet } from "../config/set.js";
import type { MountPlumbing } from "./plumbing.js";
import type { ProjectGitError, UnknownCheckoutError } from "./run.js";
import { inspectCheckouts } from "./run.js";

/**
 * Names `add` refuses: `add`, `mount` and `update` are subcommands of `okfit bundles`, so a checkout so named could
 * not be addressed; `constructor` and `prototype` are the names the name pattern admits that the kit's config merge
 * treats as prototype keys and drops (a project file and a local file that both exist lose a checkout so named,
 * silently), and that config loading now refuses.
 *
 * @public
 */
export const RESERVED_CHECKOUT_NAMES: ReadonlyArray<string> = ["add", "mount", "update", "constructor", "prototype"];

/**
 * Why a declaration was refused. Every code is a refused request (exit 64), raised before anything is written.
 *
 * - `name-exists`: the name is declared in the project or the local file already.
 * - `name-invalid`, `name-reserved`: the name fails the config's name rule, or is one of {@link RESERVED_CHECKOUT_NAMES}.
 * - `credential`: a URL for the PROJECT config holds a credential (it would be committed).
 * - `flag-unsupported`: a flag that has no meaning for the command.
 * - `repo-no-identity`: the repository is a path or a `file://` URL, which names no repository.
 * - `value-invalid`: a value fails the config schema's own checks (`detail` carries the schema's words).
 * - `not-declarable`: the engine's per-checkout rules refuse the declaration in this project (inside another checkout,
 *   under `.git`, a submodule in the local file, outside the project, ...).
 * - `layout-unsupported`: the file's own layout cannot take a new `[checkouts.<name>]` table (an inline `checkouts`).
 * - `config-unparseable`: the target file is not valid TOML.
 * - `config-link`: the target file is a symbolic link; nothing is written through it (a directory above it that is a link
 *   is followed, as everywhere in okfit).
 * - `no-config`: the project has no project config file to write to.
 *
 * @public
 */
export const DeclareCheckoutCode = Schema.Literals([
	"name-exists",
	"name-invalid",
	"name-reserved",
	"credential",
	"flag-unsupported",
	"repo-no-identity",
	"value-invalid",
	"not-declarable",
	"layout-unsupported",
	"config-unparseable",
	"config-link",
	"no-config",
]);
/** @public */
export type DeclareCheckoutCode = typeof DeclareCheckoutCode.Type;

/**
 * A checkout declaration was refused and nothing was written.
 *
 * @public
 */
export class DeclareCheckoutError extends Schema.TaggedError<DeclareCheckoutError>()("DeclareCheckoutError", {
	code: DeclareCheckoutCode,
	/** The checkout's name; empty when none was settled. (Not `name`: that would become the error's own `name`.) */
	checkout: Schema.String,
	detail: Schema.String,
}) {
	/** A refused request (exit 64). */
	override readonly [Runtime.errorExitCode] = 64;
	override get message(): string {
		return this.detail;
	}
}

/**
 * The config file changed under okfit: between the read and the write (nothing was written), or right after the write
 * (the new table is not in the file any more). Exit 1.
 *
 * @public
 */
export class CheckoutConfigChangedError extends Schema.TaggedError<CheckoutConfigChangedError>()(
	"CheckoutConfigChangedError",
	{ path: Schema.String, afterWrite: Schema.Boolean },
) {
	override readonly [Runtime.errorExitCode] = 1;
	override get message(): string {
		return this.afterWrite
			? `${this.path} changed underneath okfit right after it was written: the new table is not in it. Check the file and run the command again`
			: `${this.path} changed while okfit was working on it; nothing was written. Run the command again`;
	}
}

/**
 * Another process holds the lock file beside the config (exit 1).
 *
 * @public
 */
export class CheckoutConfigLockedError extends Schema.TaggedError<CheckoutConfigLockedError>()(
	"CheckoutConfigLockedError",
	{
		path: Schema.String,
		lock: Schema.String,
		/** What the lock records, `pid <pid> at <time>`, when it holds exactly what okfit writes; absent for anything else. */
		holder: Schema.optionalKey(Schema.String),
	},
) {
	override readonly [Runtime.errorExitCode] = 1;
	override get message(): string {
		const detail = this.holder === undefined ? "" : `, written by ${this.holder}`;
		return `another okfit process is editing ${this.path} (lock ${this.lock}${detail}); if that process is no longer running, delete the lock file`;
	}
}

/**
 * Something that is not a lock file okfit wrote sits where the lock goes (a directory, a link): it is never retried or
 * removed (exit 1).
 *
 * @public
 */
export class CheckoutConfigLockInTheWayError extends Schema.TaggedError<CheckoutConfigLockInTheWayError>()(
	"CheckoutConfigLockInTheWayError",
	{ lock: Schema.String },
) {
	override readonly [Runtime.errorExitCode] = 1;
	override get message(): string {
		return `${this.lock} is in the way and is not a lock file okfit wrote; remove it`;
	}
}

/**
 * The config file to edit no longer exists (it was deleted after it was found), so nothing was written and it is not
 * created (exit 1). The local file is the one okfit creates when absent.
 *
 * @public
 */
export class CheckoutConfigGoneError extends Schema.TaggedError<CheckoutConfigGoneError>()("CheckoutConfigGoneError", {
	path: Schema.String,
}) {
	override readonly [Runtime.errorExitCode] = 1;
	override get message(): string {
		return `${this.path} no longer exists; nothing was written`;
	}
}

/**
 * The config file could not be read or written for a reason of the file system, said in words (exit 1).
 *
 * @public
 */
export class CheckoutConfigIoError extends Schema.TaggedError<CheckoutConfigIoError>()("CheckoutConfigIoError", {
	path: Schema.String,
	action: Schema.Literals(["read", "write"]),
	cause: Schema.Literals(["permission-denied", "not-found", "not-a-file", "other"]),
}) {
	override readonly [Runtime.errorExitCode] = 1;
	override get message(): string {
		const why = {
			"permission-denied": "permission denied (the file or its directory is read-only or not accessible)",
			"not-found": "it or its directory does not exist",
			"not-a-file": "it is not a regular file",
			other: "the file system refused",
		}[this.cause];
		return `cannot ${this.action} ${this.path}: ${why}`;
	}
}

/**
 * One `[checkouts.<name>]` table to declare. `Option` fields that are `None` are not written.
 *
 * @public
 */
export interface CheckoutDeclaration {
	readonly name: string;
	/** The repository identity, as the config's `repo` key accepts it. */
	readonly repo: string;
	/** Where to fetch from, when not the URL derived from `repo`. */
	readonly url: Option.Option<string>;
	/** Relative to the config file's directory. */
	readonly path: string;
	readonly kind: "submodule" | "clone";
	readonly branch: Option.Option<string>;
	readonly bundles: Option.Option<ReadonlyArray<string>>;
	readonly access: Option.Option<Access>;
	readonly purpose: Option.Option<string>;
}

type Raw = Record<string, unknown>;

/** The declaration's keys in the order they are written: `repo`, `url`, `path`, `kind`, `branch`, `bundles`, `access`, `purpose`. */
const rawOf = (declaration: CheckoutDeclaration): Raw => ({
	repo: declaration.repo,
	...(Option.isSome(declaration.url) ? { url: declaration.url.value } : {}),
	path: declaration.path,
	kind: declaration.kind,
	...(Option.isSome(declaration.branch) ? { branch: declaration.branch.value } : {}),
	...(Option.isSome(declaration.bundles) ? { bundles: [...declaration.bundles.value] } : {}),
	...(Option.isSome(declaration.access) ? { access: declaration.access.value } : {}),
	...(Option.isSome(declaration.purpose) ? { purpose: declaration.purpose.value } : {}),
});

const refused = (code: DeclareCheckoutCode, checkout: string, detail: string) =>
	new DeclareCheckoutError({ code, checkout, detail });

/** The newline a document uses: CRLF when most of its line breaks are, else LF (an empty document, LF). */
const newlineOf = (text: string): "\n" | "\r\n" => {
	const crlf = (text.match(/\r\n/g) ?? []).length;
	const lf = (text.match(/\n/g) ?? []).length - crlf;
	return crlf > lf ? "\r\n" : "\n";
};

/**
 * The first lines of `text` that are comments with no blank line before them, as a length: comments directly under a
 * key belong to the table above them, comments after a blank line belong to what follows.
 */
const leadingCommentLength = (text: string): number => {
	let length = 0;
	for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
		if (!line.trim().startsWith("#")) break;
		length += line.length;
	}
	return length;
};

/**
 * Where the new table goes: after the last `[checkouts...]` section's last key and the comments directly under it, else
 * at the end of the text.
 */
const insertionOffset = (text: string, document: TomlDocument): number => {
	const expressions = document.expressions;
	let section = -1;
	expressions.forEach((expression, index) => {
		if (expression._tag === "TomlTableHeader" && expression.keyPath[0]?.value === "checkouts") section = index;
	});
	if (section < 0) return text.length;
	const header = expressions[section];
	let end = (header?.offset ?? 0) + (header?.length ?? 0);
	let last = section;
	for (const [index, expression] of expressions.entries()) {
		if (index <= section) continue;
		if (expression._tag === "TomlTableHeader" || expression._tag === "TomlArrayTableHeader") break;
		if (expression._tag === "TomlKeyValue") {
			end = expression.offset + expression.length;
			last = index;
		}
	}
	const next = expressions[last + 1];
	return next !== undefined && next._tag === "TomlTrivia" && next.offset === end
		? end + leadingCommentLength(next.text)
		: end;
};

const without = (table: unknown, key: string): Raw => {
	const copy: Raw = {};
	if (typeof table === "object" && table !== null) {
		for (const own of Object.keys(table))
			if (own !== key)
				Object.defineProperty(copy, own, {
					value: (table as Raw)[own],
					enumerable: true,
					writable: true,
					configurable: true,
				});
	}
	return copy;
};

const checkoutsOf = (value: unknown): unknown =>
	typeof value === "object" && value !== null && Object.hasOwn(value, "checkouts")
		? (value as Raw).checkouts
		: undefined;

/**
 * The text of a config file with one `[checkouts.<name>]` table added: every byte of `text` is kept (comments, key
 * order, blank lines, a byte order mark, the file's own newline) and the table is inserted after the last existing
 * `[checkouts...]` section, else at the end. Pure.
 *
 * @remarks
 * The kit's `TomlFormat.modify` cannot do this: it never creates an intermediate table (`checkouts` must already
 * exist) and, when it does insert, writes an inline entry under the parent rather than a `[checkouts.<name>]` header;
 * an inline `checkouts = { ... }` refuses an insert. So the table is rendered here and spliced in, and the result is
 * proven: it must parse, hold exactly the declared values under `checkouts.<name>`, and leave the rest of the document
 * (parsed) unchanged. A file whose layout cannot take the table (an inline `checkouts`) fails
 * `layout-unsupported`; one that is not TOML fails `config-unparseable`; a name the file already declares fails
 * `name-exists`. Keys are written in the order `repo`, `url`, `path`, `kind`, `branch`, `bundles`, `access`,
 * `purpose`; absent options are not written; the values are rendered by the kit's `Toml.stringifyResult`. Comments
 * directly under the last key of the last `[checkouts...]` table stay with that table (the new one follows them);
 * comments after a blank line belong to what follows. One blank line separates the new table from what is before and
 * after it.
 *
 * @public
 */
export const declareCheckoutText = (
	text: string,
	declaration: CheckoutDeclaration,
): Result.Result<string, DeclareCheckoutError> => {
	const name = declaration.name;
	const raw = rawOf(declaration);
	const parsed = Toml.parseResult(text);
	if (Result.isFailure(parsed)) return Result.fail(refused("config-unparseable", name, parsed.failure.message));
	const checkouts = checkoutsOf(parsed.success);
	if (typeof checkouts === "object" && checkouts !== null && Object.hasOwn(checkouts, name)) {
		return Result.fail(refused("name-exists", name, `checkout "${name}" is already declared in this file`));
	}
	const document = TomlDocument.parseResult(text);
	if (Result.isFailure(document)) return Result.fail(refused("config-unparseable", name, document.failure.message));

	const newline = newlineOf(text);
	const offset = insertionOffset(text, document.success);
	const before = text.slice(0, offset);
	const after = text.slice(offset);
	// The kit renders an unpaired surrogate as is, and a UTF-8 write would turn it into U+FFFD: refuse it here.
	if (
		Object.values(raw)
			.flat()
			.some((item) => /[\uD800-\uDFFF]/u.test(String(item)))
	) {
		return Result.fail(refused("value-invalid", name, "a value holds an unpaired surrogate, which TOML cannot carry"));
	}
	// The values are rendered by the kit (`Toml.stringifyResult`), as a table named `<name>`; its header becomes
	// `[checkouts.<name>]`. A value TOML cannot carry (an unpaired surrogate) fails here.
	const rendered = Toml.stringifyResult({ [name]: raw }, { newline });
	if (Result.isFailure(rendered)) return Result.fail(refused("value-invalid", name, rendered.failure.message));
	const table = `[checkouts.${name}]${rendered.success.slice(`[${name}]`.length)}`;
	// One blank line between what came before and the table (none at the start of a document), and one between the
	// table and whatever follows it: a header is never glued to it.
	const lead =
		before === "" ? "" : `${before.endsWith("\n") ? "" : newline}${/(\r?\n){2}$/.test(before) ? "" : newline}`;
	const trail = after === "" || /^\r?\n/.test(after) ? "" : newline;
	const next = `${before}${lead}${table}${trail}${after}`;

	const proven = Toml.parseResult(next);
	if (Result.isFailure(proven)) {
		return Result.fail(
			refused(
				"layout-unsupported",
				name,
				`this file's layout cannot take a [checkouts.${name}] table (${proven.failure.message}); declare it by hand`,
			),
		);
	}
	const written = checkoutsOf(proven.success);
	const holds =
		typeof written === "object" &&
		written !== null &&
		Object.hasOwn(written, name) &&
		Equal.equals((written as Raw)[name], raw) &&
		Equal.equals(without(written, name), without(checkouts, "")) &&
		Equal.equals(without(proven.success, "checkouts"), without(parsed.success, "checkouts"));
	if (!holds) {
		return Result.fail(
			refused(
				"layout-unsupported",
				name,
				`this file's layout cannot take a [checkouts.${name}] table; declare it by hand`,
			),
		);
	}
	return Result.succeed(next);
};

const isRefusal = (error: PlatformError.PlatformError): boolean =>
	error.reason._tag === "PermissionDenied" && error.reason.module === "AtomicFile";

/** A confined read or write refused the file: it is a symbolic link (anything above it that is a link is followed). */
const linkRefusal = (file: string) =>
	refused(
		"config-link",
		"",
		`${file} is a symbolic link; okfit does not write through links: edit the file it points to, or pass --config <that file>`,
	);

/** A file-system failure on the config, as a typed error in words; no raw platform text, no temp-file path. */
const ioError = (
	file: string,
	action: "read" | "write",
	error: PlatformError.PlatformError,
): Effect.Effect<never, CheckoutConfigIoError, FileSystem.FileSystem> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const directory = yield* fs.stat(file).pipe(
			Effect.map((info) => info.type === "Directory"),
			Effect.orElseSucceed(() => false),
		);
		const tag = error.reason._tag;
		return yield* new CheckoutConfigIoError({
			path: file,
			action,
			cause: directory
				? "not-a-file"
				: tag === "PermissionDenied"
					? "permission-denied"
					: tag === "NotFound"
						? "not-found"
						: "other",
		});
	});

/**
 * Reads a config file as `declareCheckoutText` needs it: the text exactly as on disk (a byte order mark kept), `None`
 * when the file is absent. The read is confined to the file's own directory and refuses a symbolic link at the file
 * (`config-link`); a failure of the file system is a {@link CheckoutConfigIoError}.
 *
 * @public
 */
export const readDeclaringConfig = (
	file: string,
): Effect.Effect<
	Option.Option<string>,
	DeclareCheckoutError | CheckoutConfigIoError,
	FileSystem.FileSystem | Path.Path
> =>
	Effect.gen(function* () {
		const path = yield* Path.Path;
		return yield* AtomicFile.readText(file, { confineTo: path.dirname(file) }).pipe(
			Effect.map(({ text }) => Option.some(text)),
			Effect.catchTag(
				"PlatformError",
				(
					error,
				): Effect.Effect<Option.Option<string>, DeclareCheckoutError | CheckoutConfigIoError, FileSystem.FileSystem> =>
					error.reason._tag === "NotFound"
						? Effect.succeed(Option.none<string>())
						: isRefusal(error)
							? Effect.fail(linkRefusal(file))
							: ioError(file, "read", error),
			),
		);
	});

/**
 * Writes `next` to `file`: an atomic replace confined to the file's directory (a symbolic link at the file is refused
 * as `config-link`; nothing is written through it). Before writing, the file is read again: when it is not `expected`
 * (the text the edit was computed from, `None` for an absent file) nothing is written and
 * {@link CheckoutConfigChangedError} fails. A failure of the file system is a {@link CheckoutConfigIoError}.
 *
 * @remarks
 * A directory ABOVE the file that is a symbolic link is followed, as a link the consumer holds is everywhere in okfit
 * (`--config linked/okfit.toml` edits the real file behind `linked`); only a link at the file itself is refused.
 * This function takes no lock: {@link declareCheckout} does.
 *
 * @public
 */
export const writeDeclaredConfig = (input: {
	readonly file: string;
	readonly expected: Option.Option<string>;
	readonly next: string;
}): Effect.Effect<
	void,
	DeclareCheckoutError | CheckoutConfigChangedError | CheckoutConfigIoError,
	FileSystem.FileSystem | Path.Path
> =>
	Effect.gen(function* () {
		const path = yield* Path.Path;
		const now = yield* readDeclaringConfig(input.file);
		if (Option.getOrUndefined(now) !== Option.getOrUndefined(input.expected)) {
			return yield* new CheckoutConfigChangedError({ path: input.file, afterWrite: false });
		}
		yield* AtomicFile.write(input.file, input.next, { confineTo: path.dirname(input.file) }).pipe(
			Effect.catchTag(
				"PlatformError",
				(error): Effect.Effect<never, DeclareCheckoutError | CheckoutConfigIoError, FileSystem.FileSystem> =>
					isRefusal(error) ? Effect.fail(linkRefusal(input.file)) : ioError(input.file, "write", error),
			),
		);
	});

/** The lock file beside a config: `<config file name>.okfit-lock`. Not a config name, so discovery and `validate` never see it. */
const lockPathOf = (file: string): string => `${file}.okfit-lock`;

class LockHeld extends Schema.TaggedError<LockHeld>()("LockHeld", {}) {}

/** What okfit writes into a lock: `<pid> <ISO time>` and a newline. Anything else (a time that is no real date included) is not read as a holder. */
const LOCK_CONTENT = /^(\d{1,10}) (\d{4}-\d{2}-\d{2}T[\d:.]{8,16}Z)\n?$/;

/**
 * What a lock already there records, read defensively: at most 128 bytes are read, and only the exact shape okfit
 * writes counts (so no escape sequence or other text of someone else's is ever echoed). A directory, a link or any
 * other entry that is not a regular file is `"in-the-way"`.
 */
const inspectLock = (lock: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const info = yield* fs.stat(lock).pipe(Effect.option);
		// `stat` follows a link: a link is looked at on its own, by reading what it is without following it.
		const link = yield* fs.readLink(lock).pipe(
			Effect.as(true),
			Effect.orElseSucceed(() => false),
		);
		if (link || Option.isNone(info) || info.value.type !== "File") return "in-the-way" as const;
		if (Number(info.value.size) > 128) return undefined;
		const text = yield* fs.readFileString(lock).pipe(Effect.orElseSucceed(() => ""));
		const match = LOCK_CONTENT.exec(text);
		if (match === null) return undefined;
		// The shape alone admits 2026-13-45T99:99:99Z: only a time that is a real date counts (JS rolls 02-30 over to
		// 03-02, so the instant must read back as the same calendar second).
		const when = new Date(match[2] ?? "");
		if (Number.isNaN(when.getTime()) || when.toISOString().slice(0, 19) !== (match[2] ?? "").slice(0, 19))
			return undefined;
		return `pid ${match[1]} at ${match[2]}`;
	});

/**
 * Takes the lock for the rest of the scope: an exclusive create (`open` with `wx`, `O_CREAT | O_EXCL`, which fails on
 * any existing entry and does not follow a link at the final component) holding `<owner> <ISO time>`, retried a few
 * times, then released on success, failure and interruption. A lock that is already there is never removed, however old:
 * okfit cannot tell a dead holder from a slow one, and a wrong guess loses a write.
 */
const holdLock = (
	file: string,
	options: { readonly attempts: number; readonly interval: Duration.Input; readonly owner: string },
) =>
	Effect.acquireRelease(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const lock = lockPathOf(file);
			const take = Effect.gen(function* () {
				const millis = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
				const body = new TextEncoder().encode(`${options.owner} ${new Date(millis).toISOString()}\n`);
				yield* Effect.scoped(
					Effect.gen(function* () {
						const handle = yield* fs.open(lock, { flag: "wx" });
						yield* handle.writeAll(body);
					}),
				);
			}).pipe(
				Effect.catchTag(
					"PlatformError",
					(
						error,
					): Effect.Effect<
						never,
						LockHeld | CheckoutConfigLockInTheWayError | CheckoutConfigIoError,
						FileSystem.FileSystem
					> =>
						error.reason._tag === "AlreadyExists"
							? Effect.flatMap(
									inspectLock(lock),
									(seen): Effect.Effect<never, LockHeld | CheckoutConfigLockInTheWayError> =>
										seen === "in-the-way"
											? Effect.fail(new CheckoutConfigLockInTheWayError({ lock }))
											: Effect.fail(new LockHeld()),
								)
							: ioError(file, "write", error),
				),
			);
			yield* take.pipe(
				Effect.retry({
					schedule: Schedule.spaced(options.interval),
					times: options.attempts,
					while: (error) => error._tag === "LockHeld",
				}),
				Effect.catchTag("LockHeld", () =>
					Effect.flatMap(inspectLock(lock), (seen) =>
						Effect.fail(
							new CheckoutConfigLockedError({
								path: file,
								lock,
								...(seen === undefined || seen === "in-the-way" ? {} : { holder: seen }),
							}),
						),
					),
				),
			);
			return lock;
		}),
		(lock) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.remove(lock, { force: true })).pipe(Effect.ignore),
	);

/** Whether `text` holds a `[checkouts.<name>]` table. */
const holdsTable = (text: string, name: string): boolean => {
	const parsed = Toml.parseResult(text);
	if (Result.isFailure(parsed)) return false;
	const table = checkoutsOf(parsed.success);
	return typeof table === "object" && table !== null && Object.hasOwn(table, name);
};

/**
 * Adds the declaration's table to `file` as one serialised edit: it takes the lock file beside the PROJECT config
 * (`<lockFile>.okfit-lock`, `lockFile` defaulting to `file`; exclusive create, retried for about two seconds, released
 * on success, failure and interruption), runs `check` (the caller's validation, on what is on disk now), reads the
 * config, computes the new text with {@link declareCheckoutText}, writes it (confined, atomic, refusing a file that
 * changed since it was read) and reads it back to confirm the new table is there.
 *
 * @remarks
 * One lock per project: a table for the project file and one for the local file share the project config's lock, and
 * the duplicate-name check in `check` runs under it, so the same name cannot land in both files. Two simultaneous adds
 * never lose a table: the second waits for the first, or fails with {@link CheckoutConfigLockedError} having written
 * nothing. A leftover lock (a killed process) is reported with what it records and the file to delete; okfit never
 * removes one itself, because it cannot tell a dead holder from a slow one and a wrong guess loses a write. A lock path
 * that is a directory or a link is {@link CheckoutConfigLockInTheWayError}. The lock is not a config name, so discovery
 * and `okfit validate` ignore it. `options.owner` is written into the lock beside the time (the front end passes its
 * process id; the engine reads no process). A file that is absent is created unless `mayCreate` is `false`
 * ({@link CheckoutConfigGoneError}): the project config is never created, the local one is; and when `lockFile` names
 * another file (the project config, while the local one is edited) that file must still exist under the lock, or the
 * same error names it and nothing is created.
 *
 * @public
 */
export const declareCheckout = Effect.fn("Checkouts.declare")(function* <E = never, R = never>(input: {
	readonly file: string;
	readonly declaration: CheckoutDeclaration;
	/** The file whose name the lock takes (the project config); default `file`. */
	readonly lockFile?: string;
	/** Runs under the lock, before the file is read; its failure ends the edit with nothing written. */
	readonly check?: Effect.Effect<void, E, R>;
	/** Whether an absent `file` is created (default `true`). */
	readonly mayCreate?: boolean;
	readonly lock?: {
		readonly attempts?: number;
		readonly interval?: Duration.Input;
		readonly owner?: string;
	};
}) {
	const lock = {
		attempts: input.lock?.attempts ?? 10,
		interval: input.lock?.interval ?? Duration.millis(200),
		owner: input.lock?.owner ?? "okfit",
	};
	yield* Effect.scoped(
		Effect.gen(function* () {
			yield* holdLock(input.lockFile ?? input.file, lock);
			// The lock file is the project config. Editing another file (the local one) still needs it to be there: a
			// project config deleted since it was found is as gone for the local edit as for its own.
			if (input.lockFile !== undefined && input.lockFile !== input.file) {
				const project = yield* readDeclaringConfig(input.lockFile);
				if (Option.isNone(project)) return yield* new CheckoutConfigGoneError({ path: input.lockFile });
			}
			const current = yield* readDeclaringConfig(input.file);
			if (Option.isNone(current) && input.mayCreate === false) {
				return yield* new CheckoutConfigGoneError({ path: input.file });
			}
			if (input.check !== undefined) yield* input.check;
			const next = declareCheckoutText(
				Option.getOrElse(current, () => ""),
				input.declaration,
			);
			if (Result.isFailure(next)) return yield* next.failure;
			yield* writeDeclaredConfig({ file: input.file, expected: current, next: next.success });
			const after = yield* readDeclaringConfig(input.file);
			if (!Option.exists(after, (text) => holdsTable(text, input.declaration.name))) {
				return yield* new CheckoutConfigChangedError({ path: input.file, afterWrite: true });
			}
		}),
	);
});

/** The URL schemes whose user is a login name, not a token: the ssh family. */
const SSH_SCHEMES = new Set(["ssh", "git+ssh", "ssh+git"]);

/**
 * Whether the declaration's `url` or `repo` carries a credential. The kit parses the address (`GitRemote.parse`); what
 * is added around it: a URL-form value is a credential when `GitRemote.format` of the parse differs from the text (the
 * parse drops a password), when its path holds a query (`?`) or a fragment (`#`), or when it has a user on any scheme
 * outside the ssh family (`ssh`, `git+ssh`, `ssh+git`: there a user is a login name, elsewhere a token). Every other
 * form (scp, a path, a transport) is a credential when `GitRemote.redactText` changes it, so `git@host:a/b` is not one.
 *
 * @public
 */
export const declarationHoldsCredential = (declaration: CheckoutDeclaration): boolean =>
	[declaration.repo, ...(Option.isSome(declaration.url) ? [declaration.url.value] : [])].some((text) => {
		const parsed = GitRemote.parse(text.trim());
		if (Option.isNone(parsed)) return false;
		const form = parsed.value;
		if (form._tag !== "GitRemoteUrl") return GitRemote.redactText(text.trim()) !== text.trim();
		// `format` is verbatim but for the password, which the parse drops: a difference is a password.
		return (
			GitRemote.format(form) !== text.trim() ||
			form.path.includes("?") ||
			form.path.includes("#") ||
			(form.user !== undefined && !SSH_SCHEMES.has(form.scheme.toLowerCase()))
		);
	});

/** Each checkout key and the flag (or argument) that sets it. */
const FLAG_OF: Readonly<Record<string, string>> = {
	repo: "<repo>",
	url: "--url",
	path: "--path",
	kind: "--kind",
	branch: "--branch",
	bundles: "--bundles",
	access: "--access",
	purpose: "--purpose",
};

const POINTER = /\s*at \["checkouts"\]\["[^"]*"\]\["([a-z_]+)"\](?:\[\d+\])?/g;

/**
 * A schema refusal's text with the document pointers (`at ["checkouts"]["name"]["branch"]`) removed and the flag that
 * sets each failing key put in front: `--branch: Expected ...`. The schema writes each refusal before its pointer;
 * several refusals of one key read as sentences joined by `; `, and each further key adds its own `--flag: ...` after
 * a `; `. A pointer to a key no flag sets leaves the schema's own text.
 */
const flagMessage = (message: string): string => {
	const pieces = message.split(POINTER);
	if (pieces.length < 3) return message;
	const byFlag = new Map<string, Array<string>>();
	let last: string | undefined;
	for (let index = 0; index + 1 < pieces.length; index += 2) {
		const flag = FLAG_OF[pieces[index + 1] ?? ""];
		if (flag === undefined) return message;
		const sentence = (pieces[index] ?? "").replace(/\s+/g, " ").trim();
		const sentences = byFlag.get(flag) ?? [];
		if (sentence !== "") sentences.push(sentence);
		byFlag.set(flag, sentences);
		last = flag;
	}
	// Text after the last pointer belongs to the last key.
	const tail = (pieces.at(-1) ?? "").replace(/\s+/g, " ").trim();
	if (tail !== "" && last !== undefined) byFlag.get(last)?.push(tail);
	return [...byFlag].map(([flag, sentences]) => `${flag}: ${sentences.join("; ")}`).join("; ");
};

/**
 * Judges a declaration before anything is written: the name against the config's name rule, the reserved subcommand
 * names and both config files, every value against the config schema's own checks, and then the engine's own
 * per-checkout rules by resolving the bundle set the declaration WOULD make and inspecting that one checkout (a
 * read-only look: no write, no network). Any refusal is a {@link DeclareCheckoutError}; the engine's set errors fail
 * as they do everywhere.
 *
 * @remarks
 * `local` says which file will hold the table. The candidate is the resolved config with the new table merged in, so
 * the project's checkouts, bundles and the other file all take part in the rules (inside or around another checkout,
 * under `.git`, a submodule in the local file, outside the project, ...).
 *
 * @public
 */
export const validateDeclaration = (input: {
	readonly resolved: ResolvedProjectConfig;
	readonly declaration: CheckoutDeclaration;
	readonly local: boolean;
}): Effect.Effect<
	void,
	DeclareCheckoutError | PlatformError.PlatformError | UnknownCheckoutError | ProjectGitError,
	FileSystem.FileSystem | Path.Path | Git | MountPlumbing
> =>
	Effect.gen(function* () {
		const { resolved, declaration, local } = input;
		const name = declaration.name;
		if (!Reference.NAME_PATTERN.test(name) || Reference.RESERVED_SCHEMES.has(name)) {
			return yield* refused(
				"name-invalid",
				name,
				`"${name}" is not a valid checkout name: a lower-case letter, then lower-case letters, digits or hyphens, two to 32 characters in all, and not a URL scheme such as http or file; pick one with --name`,
			);
		}
		if (RESERVED_CHECKOUT_NAMES.includes(name)) {
			return yield* refused(
				"name-reserved",
				name,
				name === "constructor" || name === "prototype"
					? `"${name}" is a prototype key, which the config merge drops (a checkout so named vanishes once a local config exists, and config loading refuses it); pick another name with --name`
					: `"${name}" is a subcommand of okfit bundles, so a checkout named that could not be addressed; pick another name with --name`,
			);
		}
		// The project config is committed (a submodule's url is copied into .gitmodules): never a credential there.
		if (!local && declarationHoldsCredential(declaration)) {
			return yield* refused(
				"credential",
				name,
				"the repository or --url holds a credential, and the project config is committed (for a submodule it is copied into .gitmodules); a user name in an https URL counts: use a credential helper, an ssh URL, or --local",
			);
		}
		for (const [file, config] of [
			["project", resolved.fileConfig],
			["local", Option.getOrUndefined(resolved.localConfig)],
		] as const) {
			const declared = config?.checkouts;
			if (declared !== undefined && Object.hasOwn(declared, name)) {
				return yield* refused("name-exists", name, `checkout "${name}" is already declared in the ${file} config`);
			}
		}
		const fragment = yield* Schema.decodeUnknownEffect(OkfitConfig)(
			{ checkouts: { [name]: rawOf(declaration) } },
			{ onExcessProperty: "error", errors: "all" },
		).pipe(Effect.mapError((error) => refused("value-invalid", name, flagMessage(error.message))));
		const candidate: ResolvedProjectConfig = {
			...resolved,
			config: OkfitConfig.merge(resolved.config, fragment),
			...(local
				? {
						localConfig: Option.some(
							OkfitConfig.merge(
								Option.getOrElse(resolved.localConfig, () => ({ extensions: {} })),
								fragment,
							),
						),
					}
				: { fileConfig: OkfitConfig.merge(resolved.fileConfig, fragment) }),
		};
		// A set that cannot exist with the new table in it (a clone that contains the project root, a path outside the
		// project...) is this declaration's refusal; its own words say which rule.
		const set = yield* resolveBundleSet(candidate).pipe(
			Effect.catchTag("BundleSetConfigError", (error) => Effect.fail(refused("not-declarable", name, error.message))),
		);
		const reports = yield* inspectCheckouts(set, { fetch: false, names: [name] }).pipe(
			Effect.catchTag("BundleSetConfigError", (error) => Effect.fail(refused("not-declarable", name, error.message))),
		);
		const row = reports[0];
		if (row !== undefined && row.state === "invalid") {
			return yield* refused(
				"not-declarable",
				name,
				Option.getOrElse(row.detail, () => "its path goes through a link stored in another checkout that leaves it"),
			);
		}
	});
