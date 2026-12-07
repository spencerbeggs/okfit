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
	/**
	 * The parser's own `offset` and `length` into `text` (UTF-16 code units), when it gave a position. `range` loses the
	 * length at a line break or the end of the text.
	 */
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
 * What one event does to the config files on record, applied in the event's one apply turn.
 *
 * @internal
 */
export type ConfigAction =
	| {
			readonly _tag: "accept";
			readonly role: ConfigRole;
			readonly path: string;
			readonly text: string;
			readonly value: OkfitConfig;
	  }
	| {
			readonly _tag: "reject";
			readonly role: ConfigRole;
			readonly path: string;
			readonly text: string;
			readonly message: string;
			readonly cause: unknown;
			/** The text decoded and the set it makes cannot exist: a later resolution judges the same text again. */
			readonly setFailure?: boolean;
	  }
	| { readonly _tag: "remove"; readonly path: string }
	/** The file was decoded in this event: it is listed in `ConfigDelta.decoded`. */
	| { readonly _tag: "decoded"; readonly path: string };

/**
 * What staging one file found, before anything is recorded: the answer the resolution reads it by, and what the record
 * is to be told once the resolution's outcome is known.
 *
 * @internal
 */
export type Staged =
	/** The text is on record (and not marked to be judged again): the record's answer. */
	| { readonly _tag: "Held"; readonly answer: ConfigRead }
	/** The file is not there: the failed read. A record of it is to be removed. */
	| { readonly _tag: "Gone"; readonly answer: ConfigRead }
	/** The file moved while it was decoded: the record's answer, or the decode's when there is none; nothing to record. */
	| { readonly _tag: "Moved"; readonly answer: ConfigRead }
	/**
	 * The text is new, or is marked to be judged again, and was decoded. `answer` is what the resolution reads while it
	 * does not know the set can exist: the decode when it is good, the last good value (or the failed decode) when not.
	 */
	| {
			readonly _tag: "Judged";
			readonly role: ConfigRole;
			readonly text: string;
			readonly decode: ConfigRead;
			readonly answer: ConfigRead;
	  };

/** What becomes of a staged file once the resolution that read it is settled. */
export type Fate =
	/** The set it was read for is in force: the file is accepted (a decode failure is a rejection of its own). */
	| { readonly _tag: "Stands" }
	/** The set it was read for cannot exist, and this file is among the ones rejected for it. */
	| { readonly _tag: "RejectedForSet"; readonly message: string; readonly cause: unknown }
	/** Nothing is recorded: the file belongs to no set in force. */
	| { readonly _tag: "Dropped" };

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
 * `accepted` and `rejected` list every file a value or a rejection was recorded for; `decoded` lists the files an
 * applied `decoded` action names (the ones staging decoded); `removed` the files that held a record and lost it. The
 * lists are independent: a file accepted and then removed is in both. This is the component's own count; the one an
 * event reports is net for `accepted`, `rejected` and `removed` (a file read and pruned within the event was never
 * there) and gross for `decoded`.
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
 * value in force. Plain state behind synchronous methods, apart from `stage` and `differs`, which read the file.
 *
 * @internal
 */
export interface ConfigFilesShape {
	/**
	 * Reads one file the kit's one-shot reader can decode, and answers what a resolution reads it by. Records nothing:
	 * the file's fate is applied through {@link ConfigFilesShape.apply} (see {@link stagedActions}) once the outcome of the
	 * resolution that read it is known.
	 */
	readonly stage: (
		role: ConfigRole,
		file: string,
	) => Effect.Effect<Staged, PlatformError.PlatformError, FileSystem.FileSystem>;
	/** Whether `file`'s text now differs from the text on record. A file that appeared or vanished differs. */
	readonly differs: (file: string) => Effect.Effect<boolean, PlatformError.PlatformError, FileSystem.FileSystem>;
	/** Records what an action says. */
	readonly apply: (action: ConfigAction) => void;
	/** Rule 3 for a file something else decoded: records `value` for `text`. */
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
	/** The text decoded and the set it made could not exist: a resolution that reaches the file judges it again. */
	readonly again: boolean;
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
 * The actions that record what staging one file found, once the resolution that read it is settled.
 *
 * - `Held`: nothing. `Gone`: the removal of a record, whatever the fate. `Moved`: the file is listed as decoded and
 *   nothing is recorded.
 * - `Judged` and `Stands`: a good decode is accepted, a failed one is rejected for its own text (the last good value
 *   stays). `RejectedForSet`: a good decode is rejected for the set it makes, marked to be judged again; a failed decode
 *   is still a rejection of its own text. `Dropped`: the file is only listed as decoded.
 *
 * @internal
 */
export const stagedActions = (file: string, staged: Staged, fate: Fate): ReadonlyArray<ConfigAction> => {
	switch (staged._tag) {
		case "Held":
			return [];
		case "Gone":
			return [{ _tag: "remove", path: file }];
		case "Moved":
			return [{ _tag: "decoded", path: file }];
		case "Judged": {
			const decoded: ConfigAction = { _tag: "decoded", path: file };
			if (fate._tag === "Dropped") return [decoded];
			const { role, text, decode } = staged;
			if (!decode.ok) {
				return [decoded, { _tag: "reject", role, path: file, text, message: decode.message, cause: decode.cause }];
			}
			return fate._tag === "Stands"
				? [decoded, { _tag: "accept", role, path: file, text, value: decode.config }]
				: [
						decoded,
						{ _tag: "reject", role, path: file, text, message: fate.message, cause: fate.cause, setFailure: true },
					];
		}
	}
};

/**
 * The component. `decode` defaults to `readConfigFile`, the kit's one-shot reader; it is the seam a caller with its own
 * reader passes.
 *
 * @remarks
 * For serial use: the engine calls it from one queue.
 *
 * `stage` and `differs` read the file's text to compare it with the text on record; `stage` then calls `decode` only
 * when the text differs, so a decode reads the file a second time, and then the text is read a third time. The text on
 * record is the text compared. If the third read differs from it (or the file is gone), the file moved during the
 * decode, so nothing from that decode may be recorded: the staging is `Moved`, a file with a record answers what is on
 * record, one without answers the decode's result, and the next `stage` or `differs` sees a difference and decodes
 * again. The guard cannot see a change and revert that fall entirely between the second and third reads: both texts are
 * then the one recorded, so the value is right for it.
 *
 * Contract for a caller:
 * - `stage` records nothing, not even that it decoded. A resolution stages the files it reads, learns whether the set
 *   they make can exist, and only then applies {@link stagedActions} (in the apply turn of its event). A resolution
 *   that is interrupted or fails leaves the component as it was.
 * - `stage` of a file that is not there answers `ok: false` (`config file <path> is not there`, the `NotFound` error as
 *   `cause`); any other filesystem failure propagates.
 * - Identical text decodes nothing, with one exception: a text that decoded and was rejected because the set it makes
 *   cannot exist is marked, and `stage` judges it again on every resolution that reaches it, because the decode was
 *   never at fault, only the set around it, and the set is what changed. A rejection for a parse or decode failure is
 *   not marked: the same text fails the same way.
 * - `accept` and `reject` are idempotent. `accept` of the text on record does nothing unless the file is rejected, and
 *   then it clears the rejection (and the mark) and moves the revision. `accept` of the recorded text ignores a
 *   different value. `reject` of the text on record with the message on record does nothing; another message replaces the
 *   rejection, and `reject` of the recorded text and message ignores a different role or cause.
 * - `delta.decoded` lists only files a `decoded` action named.
 * - `accept`'s `role` is not kept: only a rejection carries one.
 * - The messages and `Rejection.text` of a mounted bundle are another repository's content, and are not sanitised here;
 *   the message of a rejection for a set, whatever the file's role, may quote another repository's content too.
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
			again: false,
		};
		held.set(file, next);
		accepted.add(file);
		return next;
	};

	const reject = (
		role: ConfigRole,
		file: string,
		text: string,
		message: string,
		cause: unknown,
		again: boolean,
	): Held => {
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
			again,
		};
		held.set(file, next);
		rejected.add(file);
		return next;
	};

	const remove = (file: string): void => {
		if (held.delete(file)) removed.add(file);
	};

	return {
		stage: (role, file) =>
			Effect.gen(function* () {
				const text = yield* readText(file);
				if (Result.isFailure(text)) {
					return {
						_tag: "Gone",
						answer: { ok: false, message: `config file ${file} is not there`, cause: text.failure },
					} as const;
				}
				const record = held.get(file);
				if (record !== undefined && record.text === text.success && !record.again) {
					return { _tag: "Held", answer: record.answer } as const;
				}
				// The decode read the file itself. If the file moved meanwhile, what it decoded is not the text compared.
				const { answer, text: settled } = yield* decodeWhileSettled(
					file,
					text.success,
					decode(file).pipe(Effect.withSpan("Engine.decodeConfig", { attributes: { role } })),
				);
				if (Option.isNone(settled)) return { _tag: "Moved", answer: record?.answer ?? answer } as const;
				return {
					_tag: "Judged",
					role,
					text: settled.value,
					decode: answer,
					answer: !answer.ok && record !== undefined && record.answer.ok ? record.answer : answer,
				} as const;
			}),
		differs: (file) =>
			Effect.map(readText(file), (text) => {
				const record = held.get(file);
				return Result.isFailure(text) ? record !== undefined : record === undefined || record.text !== text.success;
			}),
		apply: (action) => {
			switch (action._tag) {
				case "accept":
					accept(action.path, action.text, action.value);
					break;
				case "reject":
					reject(action.role, action.path, action.text, action.message, action.cause, action.setFailure === true);
					break;
				case "remove":
					remove(action.path);
					break;
				case "decoded":
					decoded.add(action.path);
					break;
			}
		},
		accept: (_role, file, text, value) => {
			accept(file, text, value);
		},
		reject: (role, file, text, message, cause) => {
			reject(role, file, text, message, cause, false);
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
