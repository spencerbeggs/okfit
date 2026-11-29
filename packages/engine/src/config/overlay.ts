import type { ConfigFileReadError } from "@effected/config-file";
import {
	ConfigCodecError,
	ConfigFile,
	ConfigResolver,
	ConfigValidationError,
	MergeStrategy,
} from "@effected/config-file";
import { TomlCodec } from "@effected/config-file/toml";
import { OkfitConfig } from "@okfit/core";
import type { FileSystem, Path } from "effect";
import { Effect, Option, Schema } from "effect";
import { ConfigMalformedError } from "../errors.js";

const RawDocument = Schema.Record(Schema.String, Schema.Unknown);

type Raw = Record<string, unknown>;

const isTable = (value: unknown): value is Raw =>
	typeof value === "object" &&
	value !== null &&
	(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/** Sets `key` as an own data property, so a key named `__proto__` can never replace a prototype. */
const put = (target: Raw, key: string, value: unknown): void => {
	Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
};

/** `table[key]` only when `key` is an own property (never a prototype member such as `constructor` or `__proto__`). */
const own = (table: Raw, key: string): unknown => (Object.hasOwn(table, key) ? table[key] : undefined);

/**
 * The part of `decoded` (the whole merged document, decoded) that `raw` (the local file as written) names: the same
 * walk the merge makes, so a table recurses and an array or a scalar is taken whole. An unknown top-level key lives in
 * `extensions`, as it does in a decoded file. A key the decode dropped is left out. Every membership test and read is
 * an own-property one and every write defines an own property, so a key such as `__proto__` or `constructor` is
 * ordinary data: the merge drops `__proto__` before the decode, so it is simply absent here.
 */
const project = (raw: Raw, decoded: Raw, topLevel: boolean): Raw => {
	const out: Raw = {};
	for (const [key, written] of Object.entries(raw)) {
		const known = !topLevel || (key !== "extensions" && Object.hasOwn(OkfitConfig.fields, key));
		const extensions = own(decoded, "extensions");
		const source = known ? own(decoded, key) : isTable(extensions) ? own(extensions, key) : undefined;
		if (source === undefined) continue;
		const value = isTable(written) && isTable(source) ? project(written, source, false) : source;
		if (known) put(out, key, value);
		else {
			const current = own(out, "extensions");
			const into: Raw = isTable(current) ? current : {};
			put(into, key, value);
			put(out, "extensions", into);
		}
	}
	return out;
};

/**
 * The overlay read of one project file and its local sibling, as a `ConfigFile` over `MergeStrategy.overlay`: the kit
 * parses both documents, merges the raw tables (tables by key at every depth, arrays and scalars replace) and decodes the
 * merged document once. Both paths are given explicitly: the local path is okfit's own `localConfigPath` rule, which
 * discovery, the lints and `config set` share, so the kit's `ConfigResolver.localOverlay` (a second naming rule) is not
 * used.
 */
class OverlayConfigFile extends ConfigFile.Service<OverlayConfigFile, OkfitConfig>()("okfit/OverlayConfigFile") {}

/**
 * Validates the project file merged with its local overlay and returns the overlay's own content, decoded.
 *
 * The local file may be partial: an entry may override only some keys of a project entry, so the MERGED document must
 * satisfy the schema (the kit's `MergeStrategy.overlay`). The project file was already decoded alone by discovery, so
 * every merged failure involves a local value or a local-only entry; `ConfigValidationError.path` names the file of the
 * failure's first issue (a key missing from every file is attributed to the local file, the highest priority). The
 * returned config holds only what the local file wrote, so `merge(file, local)` is the merged document, and an entry it
 * adds alone is complete (the merged decode demands it).
 *
 * The project file is read a second time here, after discovery decoded it: a project file edited between the two
 * reads is validated as the newer text while `fileConfig` holds the older, and the next run corrects it.
 *
 * @remarks
 * The kit hands back the merged value only, not the local file's own contribution, so `project` (the walk of the
 * merged decode along the keys the local file wrote) stays local.
 */
export const readLocalOverlay = (
	projectPath: string,
	localPath: string,
): Effect.Effect<OkfitConfig, ConfigMalformedError | ConfigFileReadError, FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const file = yield* OverlayConfigFile;
		const sources = yield* file.discover;
		const merged = sources[0]?.value;
		// Only when both files vanished between the caller's existence check and this read: nothing was written locally.
		if (merged === undefined) return { extensions: {} };
		const local = yield* ConfigFile.read(localPath, { schema: RawDocument, codec: TomlCodec });
		return project(local, merged as unknown as Raw, true) as unknown as OkfitConfig;
	}).pipe(
		Effect.catchIf(
			(e): e is ConfigCodecError | ConfigValidationError =>
				e instanceof ConfigCodecError || e instanceof ConfigValidationError,
			(cause) =>
				Effect.fail(
					new ConfigMalformedError({
						path:
							(cause instanceof ConfigValidationError ? Option.getOrUndefined(cause.path) : cause.path) ?? localPath,
						cause,
					}),
				),
		),
		Effect.provide(
			ConfigFile.layer(OverlayConfigFile, {
				schema: OkfitConfig,
				codec: TomlCodec,
				strategy: MergeStrategy.overlay(),
				parseOptions: { errors: "all" },
				resolvers: [ConfigResolver.explicitPath(localPath), ConfigResolver.explicitPath(projectPath)],
			}),
		),
	);
