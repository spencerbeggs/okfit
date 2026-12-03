import { AtomicFile } from "@effected/files";
import { Context, Effect, FileSystem, Layer, Option, Path, Schema } from "effect";

/**
 * The in-flight record could not be read or written: the path, and why.
 *
 * @public
 */
export class InFlightRecordError extends Schema.TaggedError<InFlightRecordError>()("InFlightRecordError", {
	path: Schema.String,
	message: Schema.String,
}) {}

/**
 * One submission still open: what was submitted, on which branch and PR.
 *
 * @public
 */
export interface InFlightEntry {
	readonly topic: string;
	readonly branch: string;
	readonly pr: Option.Option<number>;
	readonly localCommit: string;
	readonly paths: ReadonlyArray<string>;
	readonly submittedAt: string;
}

const Entry = Schema.Struct({
	topic: Schema.String,
	branch: Schema.String,
	pr: Schema.OptionFromNullOr(Schema.Number),
	localCommit: Schema.String,
	paths: Schema.Array(Schema.String),
	submittedAt: Schema.String,
});

const Envelope = Schema.fromJsonString(Schema.Struct({ version: Schema.Number, entries: Schema.Unknown }));
const Entries = Schema.Array(Entry);

const VERSION = 1;
const FILE = "okfit-submit.json";

/**
 * The in-flight record kept in a repository's git directory (`okfit-submit.json`, `{ version: 1, entries }`). The
 * caller supplies the git directory; this service runs no git. The file is confined to it and never followed through
 * a link.
 *
 * @public
 */
export class InFlightRecord extends Context.Service<
	InFlightRecord,
	{
		readonly read: (gitDir: string) => Effect.Effect<ReadonlyArray<InFlightEntry>, InFlightRecordError>;
		readonly write: (gitDir: string, entries: ReadonlyArray<InFlightEntry>) => Effect.Effect<void, InFlightRecordError>;
	}
>()("okfit/InFlightRecord") {
	/** Bind to a const once; each call of a layer-returning function would build twice. */
	static readonly layer: Layer.Layer<InFlightRecord, never, FileSystem.FileSystem | Path.Path> = Layer.effect(
		this,
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const provide = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
				effect.pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path));
			const fail = (file: string, message: string) => new InFlightRecordError({ path: file, message });

			const read = Effect.fn("InFlightRecord.read")(function* (gitDir: string) {
				const file = path.join(gitDir, FILE);
				const text = yield* provide(AtomicFile.readText(file, { confineTo: gitDir })).pipe(
					Effect.map(({ text }) => Option.some(text)),
					Effect.catchTag("AtomicFileReadError", ({ cause }) =>
						cause.reason._tag === "NotFound"
							? Effect.succeed(Option.none<string>())
							: Effect.fail(fail(file, `cannot read the in-flight record: ${cause.message}`)),
					),
				);
				if (Option.isNone(text)) return [] as ReadonlyArray<InFlightEntry>;
				const envelope = yield* Schema.decodeUnknownEffect(Envelope)(text.value).pipe(
					Effect.mapError(() => fail(file, "the in-flight record is not a { version, entries } JSON document")),
				);
				if (envelope.version !== VERSION) {
					return yield* Effect.fail(
						fail(file, `the in-flight record is version ${envelope.version}; this okfit reads version ${VERSION}`),
					);
				}
				return yield* Schema.decodeUnknownEffect(Entries)(envelope.entries).pipe(
					Effect.mapError(() => fail(file, "the in-flight record's entries are malformed")),
				);
			});

			const write = Effect.fn("InFlightRecord.write")(function* (
				gitDir: string,
				entries: ReadonlyArray<InFlightEntry>,
			) {
				const file = path.join(gitDir, FILE);
				const encoded = yield* Schema.encodeEffect(Entries)(entries).pipe(
					Effect.mapError(() => fail(file, "the in-flight entries cannot be encoded")),
				);
				const body = `${JSON.stringify({ version: VERSION, entries: encoded }, null, "\t")}\n`;
				yield* provide(AtomicFile.write(file, body, { confineTo: gitDir })).pipe(
					Effect.mapError(({ cause }) => fail(file, `cannot write the in-flight record: ${cause.message}`)),
				);
			});

			return InFlightRecord.of({ read, write });
		}),
	);
}
