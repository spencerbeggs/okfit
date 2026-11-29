import type { ConfigFileReadError } from "@effected/config-file";
import { ConfigCodecError, ConfigFile, ConfigMerge, ConfigValidationError } from "@effected/config-file";
import { TomlCodec } from "@effected/config-file/toml";
import { OkfitConfig } from "@okfit/core";
import type { FileSystem } from "effect";
import { Effect, Option, Schema } from "effect";
import { ConfigMalformedError } from "../errors.js";

const RawDocument = Schema.Record(Schema.String, Schema.Unknown);

type Raw = Record<string, unknown>;

const isTable = (value: unknown): value is Raw =>
	typeof value === "object" &&
	value !== null &&
	(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/** Reads one TOML file as a raw table, a parse failure naming `path` as malformed. */
const readRaw = (path: string) =>
	ConfigFile.read(path, { schema: RawDocument, codec: TomlCodec }).pipe(
		Effect.catchIf(
			(e): e is ConfigCodecError | ConfigValidationError =>
				e instanceof ConfigCodecError || e instanceof ConfigValidationError,
			(cause) => Effect.fail(new ConfigMalformedError({ path, cause })),
		),
	);

/**
 * The part of `decoded` (the whole merged document, decoded) that `raw` (the local file as written) names: the same
 * walk the merge makes, so a table recurses and an array or a scalar is taken whole. An unknown top-level key lives in
 * `extensions`, as it does in a decoded file. A key the decode dropped is left out.
 */
const project = (raw: Raw, decoded: Raw, topLevel: boolean): Raw => {
	const out: Raw = {};
	for (const [key, written] of Object.entries(raw)) {
		const known = !topLevel || (key !== "extensions" && key in OkfitConfig.fields);
		const source = known ? decoded[key] : (decoded.extensions as Raw | undefined)?.[key];
		if (source === undefined) continue;
		const value = isTable(written) && isTable(source) ? project(written, source, false) : source;
		if (known) out[key] = value;
		else out.extensions = { ...(out.extensions as Raw | undefined), [key]: value };
	}
	return out;
};

/**
 * Validates the project file merged with its local overlay and returns the overlay's own content, decoded.
 *
 * The local file may be partial: an entry may override only some keys of a project entry. So the two raw tables are
 * merged first (the config merge: tables by key at every depth, arrays and scalars replace) and the MERGED document
 * must satisfy the schema. The project file was already decoded alone by discovery, so every merged failure involves
 * a local value or a local-only entry and is attributed to the local file; a failure in a rule that spans both files
 * is named local too. The returned config holds only what the local file wrote, so `merge(file, local)` is the
 * merged document, and an entry it adds alone is complete (the merged decode demands it).
 *
 * TODO(effected): partial overlay source. `MergeStrategy.layeredMerge` decodes each source before it merges; a
 * strategy that merges the raw documents and validates the result would replace this file.
 */
export const readLocalOverlay = (
	projectPath: string,
	localPath: string,
): Effect.Effect<OkfitConfig, ConfigMalformedError | ConfigFileReadError, FileSystem.FileSystem> =>
	Effect.gen(function* () {
		const local = yield* readRaw(localPath);
		const project_ = yield* readRaw(projectPath);
		const merged = ConfigMerge.deep(project_, local) as Raw;
		const decoded = yield* Schema.decodeUnknownEffect(OkfitConfig)(merged, { errors: "all" }).pipe(
			Effect.catchTag("SchemaError", (error) =>
				Effect.fail(
					new ConfigMalformedError({
						path: localPath,
						cause: new ConfigValidationError({ path: Option.some(localPath), issue: error.issue }),
					}),
				),
			),
		);
		return project(local, decoded as unknown as Raw, true) as unknown as OkfitConfig;
	});
