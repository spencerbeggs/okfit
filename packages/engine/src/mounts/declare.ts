import { AtomicFile } from "@effected/files";
import type { Git } from "@effected/git";
import { Toml, TomlDocument } from "@effected/toml";
import type { Access } from "@okfit/core";
import { OkfitConfig, Reference } from "@okfit/core";
import type { FileSystem, PlatformError } from "effect";
import { Effect, Equal, Option, Path, Result, Runtime, Schema } from "effect";
import type { ResolvedProjectConfig } from "../config/resolve.js";
import { resolveBundleSet } from "../config/set.js";
import type { MountPlumbing } from "./plumbing.js";
import type { ProjectGitError, UnknownCheckoutError } from "./run.js";
import { inspectCheckouts } from "./run.js";

/**
 * Names a checkout may not take: each is a subcommand of `okfit bundles`, so a checkout so named could not be
 * addressed.
 *
 * @public
 */
export const RESERVED_CHECKOUT_NAMES: ReadonlyArray<string> = ["add", "mount", "update"];

/**
 * Why a declaration was refused. Every code is a refused request (exit 64), raised before anything is written.
 *
 * - `name-exists`: the name is declared in the project or the local file already.
 * - `name-invalid`, `name-reserved`: the name fails the config's name rule, or is one of {@link RESERVED_CHECKOUT_NAMES}.
 * - `repo-no-identity`: the repository is a path or a `file://` URL, which names no repository.
 * - `value-invalid`: a value fails the config schema's own checks (`detail` carries the schema's words).
 * - `not-declarable`: the engine's per-checkout rules refuse the declaration in this project (inside another checkout,
 *   under `.git`, a submodule in the local file, outside the project, ...).
 * - `layout-unsupported`: the file's own layout cannot take a new `[checkouts.<name>]` table (an inline `checkouts`).
 * - `config-unparseable`: the target file is not valid TOML.
 * - `config-link`: the target file is a link, or sits behind one that leaves its directory; nothing is written through it.
 * - `no-config`: the project has no project config file to write to.
 *
 * @public
 */
export const DeclareCheckoutCode = Schema.Literals([
	"name-exists",
	"name-invalid",
	"name-reserved",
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
	/** The checkout's name; empty when none was settled. */
	name: Schema.String,
	detail: Schema.String,
}) {
	/** A refused request (exit 64). */
	override readonly [Runtime.errorExitCode] = 64;
	override get message(): string {
		return this.detail;
	}
}

/**
 * The config file changed between the read and the write, so nothing was written (exit 1).
 *
 * @public
 */
export class CheckoutConfigChangedError extends Schema.TaggedError<CheckoutConfigChangedError>()(
	"CheckoutConfigChangedError",
	{ path: Schema.String },
) {
	override readonly [Runtime.errorExitCode] = 1;
	override get message(): string {
		return `${this.path} changed while okfit was working on it; nothing was written. Run the command again`;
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

const refused = (code: DeclareCheckoutCode, name: string, detail: string) =>
	new DeclareCheckoutError({ code, name, detail });

/** A TOML basic string: `\` and `"` escaped, control characters as escapes, everything else (non-ASCII included) as written. */
const basicString = (value: string): string => {
	let out = '"';
	for (const char of value) {
		const code = char.codePointAt(0) as number;
		if (char === '"') out += '\\"';
		else if (char === "\\") out += "\\\\";
		else if (char === "\n") out += "\\n";
		else if (char === "\r") out += "\\r";
		else if (char === "\t") out += "\\t";
		else if (char === "\b") out += "\\b";
		else if (char === "\f") out += "\\f";
		else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).toUpperCase().padStart(4, "0")}`;
		else out += char;
	}
	return `${out}"`;
};

const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

const renderValue = (value: unknown): string =>
	Array.isArray(value) ? `[${value.map((item) => basicString(String(item))).join(", ")}]` : basicString(String(value));

/** The newline a document uses: CRLF when most of its line breaks are, else LF (an empty document, LF). */
const newlineOf = (text: string): "\n" | "\r\n" => {
	const crlf = (text.match(/\r\n/g) ?? []).length;
	const lf = (text.match(/\n/g) ?? []).length - crlf;
	return crlf > lf ? "\r\n" : "\n";
};

/** Where the new table goes: the end of the last `[checkouts...]` section's last key, else the end of the text. */
const insertionOffset = (text: string, document: TomlDocument): number => {
	const expressions = document.expressions;
	let section = -1;
	expressions.forEach((expression, index) => {
		if (expression._tag === "TomlTableHeader" && expression.keyPath[0]?.value === "checkouts") section = index;
	});
	if (section < 0) return text.length;
	const header = expressions[section];
	let end = (header?.offset ?? 0) + (header?.length ?? 0);
	for (const expression of expressions.slice(section + 1)) {
		if (expression._tag === "TomlTableHeader" || expression._tag === "TomlArrayTableHeader") break;
		if (expression._tag === "TomlKeyValue") end = expression.offset + expression.length;
	}
	return end;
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
 * `purpose`; absent options are not written; strings are basic strings.
 *
 * @public
 */
export const declareCheckoutText = (
	text: string,
	declaration: CheckoutDeclaration,
): Result.Result<string, DeclareCheckoutError> => {
	const name = declaration.name;
	const raw = rawOf(declaration);
	const wrongText = Object.values(raw)
		.flat()
		.find((item) => LONE_SURROGATE.test(String(item)));
	if (wrongText !== undefined) {
		return Result.fail(refused("value-invalid", name, "a value holds an unpaired surrogate, which TOML cannot carry"));
	}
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
	const table = [`[checkouts.${name}]`, ...Object.entries(raw).map(([key, value]) => `${key} = ${renderValue(value)}`)]
		.map((line) => `${line}${newline}`)
		.join("");
	// One blank line between what came before and the table; none at the start of a document.
	const lead =
		before === "" ? "" : `${before.endsWith("\n") ? "" : newline}${/(\r?\n){2}$/.test(before) ? "" : newline}`;
	const next = `${before}${lead}${table}${after}`;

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

/**
 * Reads a config file as `declareCheckoutText` needs it: the text exactly as on disk (a byte order mark kept), `None`
 * when the file is absent. The read stays inside the file's own directory and refuses a link at the file or under it
 * (`config-link`).
 *
 * @public
 */
export const readDeclaringConfig = (
	file: string,
): Effect.Effect<
	Option.Option<string>,
	DeclareCheckoutError | PlatformError.PlatformError,
	FileSystem.FileSystem | Path.Path
> =>
	Effect.gen(function* () {
		const path = yield* Path.Path;
		return yield* AtomicFile.readText(file, { confineTo: path.dirname(file) }).pipe(
			Effect.map(({ text }) => Option.some(text)),
			Effect.catchTag(
				"PlatformError",
				(error): Effect.Effect<Option.Option<string>, DeclareCheckoutError | PlatformError.PlatformError> =>
					error.reason._tag === "NotFound"
						? Effect.succeed(Option.none<string>())
						: isRefusal(error)
							? Effect.fail(refused("config-link", "", `${file} cannot be written: ${error.message}`))
							: Effect.fail(error),
			),
		);
	});

/**
 * Writes `next` to `file`: an atomic replace confined to the file's directory (a link at the file, or under a linked
 * directory that leaves it, is refused as `config-link`; nothing is written through it). Before writing, the file is
 * read again: when it is not `expected` (the text the edit was computed from, `None` for an absent file) nothing is
 * written and {@link CheckoutConfigChangedError} fails.
 *
 * @public
 */
export const writeDeclaredConfig = (input: {
	readonly file: string;
	readonly expected: Option.Option<string>;
	readonly next: string;
}): Effect.Effect<
	void,
	DeclareCheckoutError | CheckoutConfigChangedError | PlatformError.PlatformError,
	FileSystem.FileSystem | Path.Path
> =>
	Effect.gen(function* () {
		const path = yield* Path.Path;
		const now = yield* readDeclaringConfig(input.file);
		if (Option.getOrUndefined(now) !== Option.getOrUndefined(input.expected)) {
			return yield* new CheckoutConfigChangedError({ path: input.file });
		}
		yield* AtomicFile.write(input.file, input.next, { confineTo: path.dirname(input.file) }).pipe(
			Effect.catchTag(
				"PlatformError",
				(error): Effect.Effect<never, DeclareCheckoutError | PlatformError.PlatformError> =>
					isRefusal(error)
						? Effect.fail(refused("config-link", "", `${input.file} cannot be written: ${error.message}`))
						: Effect.fail(error),
			),
		);
	});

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
				`"${name}" is a subcommand of okfit bundles, so a checkout named that could not be addressed; pick another name with --name`,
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
		).pipe(Effect.mapError((error) => refused("value-invalid", name, error.message)));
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
