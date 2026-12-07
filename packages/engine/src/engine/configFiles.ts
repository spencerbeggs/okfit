import type { SourceSpan } from "@effected/source";
import { LineIndex } from "@effected/source";
import type { OkfitConfig } from "@okfit/core";
import type { PlatformError } from "effect";
import { Effect, FileSystem, Option, Result } from "effect";
import type { ConfigRead, ConfigReader } from "../config/set.js";
import { isNotFound, readConfigFile } from "../config/set.js";

/**
 * Which config file of a project a path is: the project's own, its local override, or a bundle's governing file.
 *
 * @internal
 */
export type ConfigRole = "project" | "local" | "bundle";

/**
 * A range of a text as a start and an end position, zero-based, `character` in UTF-16 code units: the language-server
 * convention, and `@effected/source`'s `SourceSpan`.
 *
 * @internal
 */
export type TextRange = SourceSpan;

/**
 * Why a config file's text was not accepted. An ordinary value, never an error.
 *
 * @internal
 */
export interface Rejection {
	readonly path: string;
	readonly role: ConfigRole;
	/** The rejected text, so identical text is not decoded again. */
	readonly text: string;
	/** `ConfigMalformedError.message` for a parse or decode failure; the resolver's message for a set that cannot exist. */
	readonly message: string;
	/** Present when the parser gave a position (a TOML syntax error); absent for a schema failure. */
	readonly range: Option.Option<TextRange>;
	/** The parser's own `offset` and `length` into `text` (UTF-16 code units) when `range` is present: `range` loses the length at a line break or the end of the text. */
	readonly location: Option.Option<Location>;
}

/**
 * Where a parser says a text went wrong: an offset into the text and a length, in UTF-16 code units.
 *
 * @internal
 */
export interface Location {
	readonly offset: number;
	readonly length: number;
}

/**
 * What the engine reports for one source: a config file on record, or the open documents.
 *
 * @internal
 */
export interface SourceState {
	readonly kind: "config" | "documents";
	/** The absolute file path; `""` for `documents`. */
	readonly path: string;
	/** Moves on every accepted change. A file that was never accepted is at 0. */
	readonly revision: number;
	readonly rejection: Option.Option<Rejection>;
}

/**
 * What the component did since the last `drain`: paths, each at most once, in the order first touched.
 *
 * `accepted` and `rejected` list every file a value or a rejection was recorded for, whether `read` decoded it or
 * `accept` and `reject` were told of it; `decoded` lists only the files `read` decoded; `removed` the files that held a
 * record and lost it. The lists are independent: a file accepted and then removed is in both.
 *
 * @internal
 */
export interface ConfigDelta {
	readonly accepted: ReadonlyArray<string>;
	readonly rejected: ReadonlyArray<string>;
	readonly decoded: ReadonlyArray<string>;
	readonly removed: ReadonlyArray<string>;
}

/**
 * The commit rule over config files: a file is accepted whole or rejected whole, and a rejection leaves the last good
 * value in force. Plain state behind synchronous methods, apart from `read` and `differs`, which read the file.
 *
 * @internal
 */
export interface ConfigFilesShape {
	/** Applies the commit rule to one file the kit's one-shot reader can decode, and answers what is in force for it. */
	readonly read: (
		role: ConfigRole,
		file: string,
	) => Effect.Effect<ConfigRead, PlatformError.PlatformError, FileSystem.FileSystem>;
	/** Whether `file`'s text now differs from the text on record. A file that appeared or vanished differs. */
	readonly differs: (file: string) => Effect.Effect<boolean, PlatformError.PlatformError, FileSystem.FileSystem>;
	/** Rule 3 for a file something else decoded (the project and local files): records `value` for `text`. */
	readonly accept: (role: ConfigRole, file: string, text: string, value: OkfitConfig) => void;
	/** Rule 4 for such a file: records the rejection; the last good value stays. */
	readonly reject: (role: ConfigRole, file: string, text: string, message: string, cause: unknown) => void;
	/** Rule 5. */
	readonly remove: (file: string) => void;
	readonly lastGood: (file: string) => Option.Option<OkfitConfig>;
	readonly rejection: (file: string) => Option.Option<Rejection>;
	readonly states: () => ReadonlyArray<SourceState>;
	readonly drain: () => ConfigDelta;
}

/** What is on record for one file. */
interface Held {
	readonly text: string;
	readonly revision: number;
	/** What is in force: the accepted value, the last good one under a rejection, or the failed read of a file never accepted. */
	readonly answer: ConfigRead;
	readonly rejection: Option.Option<Rejection>;
}

const isRecord = (value: unknown, tag: string): value is Readonly<Record<string, unknown>> =>
	typeof value === "object" && value !== null && "_tag" in value && value._tag === tag;

/**
 * The first diagnostic's `offset` and `length` of a TOML parse failure: a `ConfigCodecError` whose `cause` is a
 * `TomlParseError`; `None` for any other cause. Both are detected by `_tag`, as `config/issues.ts` does, so this module
 * imports no class from the kit.
 */
const locationOf = (cause: unknown): Option.Option<Location> => {
	if (!isRecord(cause, "ConfigCodecError") || !isRecord(cause.cause, "TomlParseError")) return Option.none();
	const { diagnostics } = cause.cause;
	const first: unknown = Array.isArray(diagnostics) ? diagnostics[0] : undefined;
	return typeof first === "object" &&
		first !== null &&
		"offset" in first &&
		"length" in first &&
		typeof first.offset === "number" &&
		typeof first.length === "number"
		? Option.some({ offset: first.offset, length: first.length })
		: Option.none();
};

/**
 * The range of a TOML parse failure, from the first diagnostic of `ConfigCodecError.cause`; `None` for any other cause.
 *
 * The kit's `TomlDiagnostic` carries `offset` and `length` (UTF-16 code units into the text it parsed); the span is
 * computed over `text`, which must be that text.
 *
 * @internal
 */
export const rangeOf = (cause: unknown, text: string): Option.Option<TextRange> =>
	Option.map(locationOf(cause), (location) => LineIndex.make(text).spanOf(location));

/**
 * Reads `file`'s text: the text, or the `NotFound` failure as a value. Any other failure fails the effect.
 */
const readText = (
	file: string,
): Effect.Effect<
	Result.Result<string, PlatformError.PlatformError>,
	PlatformError.PlatformError,
	FileSystem.FileSystem
> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const read = yield* Effect.result(fs.readFileString(file));
		if (Result.isFailure(read) && !isNotFound(read.failure)) return yield* Effect.fail(read.failure);
		return read;
	});

/**
 * `file`'s text: `None` when the file is not there. Any other failure fails the effect.
 *
 * @internal
 */
export const textOf = (
	file: string,
): Effect.Effect<Option.Option<string>, PlatformError.PlatformError, FileSystem.FileSystem> =>
	Effect.map(readText(file), (read) => (Result.isSuccess(read) ? Option.some(read.success) : Option.none<string>()));

/**
 * Runs `decode` of `file`, whose text was `before` when it began, then reads the text again: `text` is `Some(before)`
 * when both reads agree, and `None` when the file moved (or went) meanwhile, so a decode of one text is never recorded
 * under another. The one guard `read` and a caller that decodes a file on its own share.
 *
 * @internal
 */
export const decodeWhileSettled = <A, E, R>(
	file: string,
	before: string,
	decode: Effect.Effect<A, E, R>,
): Effect.Effect<
	{ readonly answer: A; readonly text: Option.Option<string> },
	E | PlatformError.PlatformError,
	R | FileSystem.FileSystem
> =>
	Effect.gen(function* () {
		const answer = yield* decode;
		const after = yield* textOf(file);
		return {
			answer,
			text: Option.isSome(after) && after.value === before ? Option.some(before) : Option.none<string>(),
		};
	});

/**
 * The component. `decode` defaults to `readConfigFile`, the kit's one-shot reader; it is the seam a caller with its own
 * reader passes.
 *
 * @remarks
 * For serial use: the engine calls it from one queue. Two concurrent `read`s of one file can both decode and move the
 * revision twice.
 *
 * `read` and `differs` read the file's text to compare it with the text on record; `read` then calls `decode` only when
 * the text differs, so a decode reads the file a second time, and then reads the text a third time. The text on record
 * is the text compared. If the third read differs from it (or the file is gone), the file moved during the decode, so
 * nothing from that decode is recorded: a file with a record answers what is on record, one without answers the
 * decode's result unrecorded, and either way the path is listed in `decoded` and nowhere else. The next `read` or
 * `differs` sees a difference and decodes again. The guard cannot see a change and revert that fall entirely between
 * the second and third reads: both texts are then the one recorded, so the value is right for it.
 *
 * Contract for a caller:
 * - `read` on a missing file answers `ok: false` (`config file <path> is not there`, the `NotFound` error as `cause`) and
 *   records the removal; any other filesystem failure propagates.
 * - `accept` and `reject` are idempotent. `accept` of the text on record does nothing unless the file is rejected, and
 *   then it clears the rejection and moves the revision. `reject` of the text on record with the message on record does
 *   nothing; another message replaces the rejection.
 * - `delta.decoded` lists only files `read` decoded.
 * - `accept`'s `role` is not kept: only a rejection carries one.
 * - The messages and `Rejection.text` of a mounted bundle are another repository's content, and are not sanitised here.
 *
 * @internal
 */
export const makeConfigFiles = (decode: ConfigReader = readConfigFile): ConfigFilesShape => {
	const held = new Map<string, Held>();
	const accepted = new Set<string>();
	const rejected = new Set<string>();
	const decoded = new Set<string>();
	const removed = new Set<string>();

	const accept = (file: string, text: string, config: OkfitConfig): Held => {
		const previous = held.get(file);
		if (previous !== undefined && previous.text === text && Option.isNone(previous.rejection)) return previous;
		const next: Held = {
			text,
			revision: (previous?.revision ?? 0) + 1,
			answer: { ok: true, config },
			rejection: Option.none(),
		};
		held.set(file, next);
		accepted.add(file);
		return next;
	};

	const reject = (role: ConfigRole, file: string, text: string, message: string, cause: unknown): Held => {
		const previous = held.get(file);
		if (
			previous !== undefined &&
			previous.text === text &&
			Option.isSome(previous.rejection) &&
			previous.rejection.value.message === message
		) {
			return previous;
		}
		const next: Held = {
			text,
			revision: previous?.revision ?? 0,
			answer: previous?.answer.ok ? previous.answer : { ok: false, message, cause },
			rejection: Option.some({
				path: file,
				role,
				text,
				message,
				range: rangeOf(cause, text),
				location: locationOf(cause),
			}),
		};
		held.set(file, next);
		rejected.add(file);
		return next;
	};

	const remove = (file: string): void => {
		if (held.delete(file)) removed.add(file);
	};

	return {
		read: (role, file) =>
			Effect.gen(function* () {
				const text = yield* readText(file);
				if (Result.isFailure(text)) {
					remove(file);
					return { ok: false, message: `config file ${file} is not there`, cause: text.failure };
				}
				const record = held.get(file);
				if (record !== undefined && record.text === text.success) return record.answer;
				// The decode read the file itself. If the file moved meanwhile, what it decoded is not the text compared.
				const { answer, text: settled } = yield* decodeWhileSettled(
					file,
					text.success,
					decode(file).pipe(
						Effect.withSpan("Engine.decodeConfig", { attributes: { role } }),
						Effect.tap(() => Effect.sync(() => decoded.add(file))),
					),
				);
				if (Option.isNone(settled)) return record?.answer ?? answer;
				return (
					answer.ok
						? accept(file, settled.value, answer.config)
						: reject(role, file, settled.value, answer.message, answer.cause)
				).answer;
			}),
		differs: (file) =>
			Effect.map(readText(file), (text) => {
				const record = held.get(file);
				return Result.isFailure(text) ? record !== undefined : record === undefined || record.text !== text.success;
			}),
		accept: (_role, file, text, value) => {
			accept(file, text, value);
		},
		reject: (role, file, text, message, cause) => {
			reject(role, file, text, message, cause);
		},
		remove,
		lastGood: (file) => {
			const answer = held.get(file)?.answer;
			return answer?.ok ? Option.some(answer.config) : Option.none();
		},
		rejection: (file) => held.get(file)?.rejection ?? Option.none(),
		states: () =>
			[...held].map(([path, record]) => ({
				kind: "config" as const,
				path,
				revision: record.revision,
				rejection: record.rejection,
			})),
		drain: () => {
			const delta: ConfigDelta = {
				accepted: [...accepted],
				rejected: [...rejected],
				decoded: [...decoded],
				removed: [...removed],
			};
			accepted.clear();
			rejected.clear();
			decoded.clear();
			removed.clear();
			return delta;
		},
	};
};
