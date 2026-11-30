import { TomlCodec } from "@effected/config-file/toml";
import { Effect, FileSystem, Option } from "effect";
import { BundleSetConfigError } from "./set.js";

/**
 * The key names a config table may not use: the kit's `ConfigMerge.deep` (the merge of a project file and its local
 * file) treats them as prototype keys and drops them, so an entry so named would vanish once a local file exists. Refused
 * outright, so the result never depends on whether a local file exists.
 *
 * @public
 */
export const RESERVED_CONFIG_NAMES: ReadonlyArray<string> = ["constructor", "prototype", "__proto__"];

/** One name-keyed table of the config schema and what its entries are called in a message. */
interface NameTable {
	/** The table's dotted path, as written in the file. */
	readonly path: string;
	readonly kind: string;
}

/** A reserved name found in a config document. */
export interface ReservedNameFinding {
	/** The table that holds the name, as written (`checkouts`, `types.Note.fields`). */
	readonly table: string;
	readonly name: string;
	/** What an entry of that table is: `checkout`, `bundle`, `reference`, `type`, `tag`, `field`, `value`. */
	readonly kind: string;
}

const isTable = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const entries = (value: unknown): ReadonlyArray<readonly [string, unknown]> =>
	isTable(value)
		? Object.keys(value).map((key) => [key, Object.getOwnPropertyDescriptor(value, key)?.value] as const)
		: [];

/**
 * Every reserved name that keys an entry of a name-keyed table of the config schema in `document`: the top-level
 * `checkouts`, `bundles`, `references`, `types` and `tags`, and under each `[types.<T>]` its `fields` and under each
 * field its `values`. The fixed-key tables (`lint`, `contribute`, `actors`, `lifecycle`, `bundle`, `bundle_set`,
 * `concepts`) have no entry names, and `extensions` holds unknown top-level keys, which are not names okfit reads.
 * Own keys only: a TOML key `__proto__` is an own property of the parsed table (the parser keeps it), so it is found here.
 *
 * @public
 */
export const reservedNames = (document: unknown): ReadonlyArray<ReservedNameFinding> => {
	const found: Array<ReservedNameFinding> = [];
	const scan = (table: NameTable, value: unknown) => {
		for (const [name] of entries(value)) {
			if (RESERVED_CONFIG_NAMES.includes(name)) found.push({ table: table.path, name, kind: table.kind });
		}
	};
	if (!isTable(document)) return found;
	const top: ReadonlyArray<NameTable> = [
		{ path: "checkouts", kind: "checkout" },
		{ path: "bundles", kind: "bundle" },
		{ path: "references", kind: "reference" },
		{ path: "types", kind: "type" },
		{ path: "tags", kind: "tag" },
	];
	for (const table of top) scan(table, Object.getOwnPropertyDescriptor(document, table.path)?.value);
	for (const [type, declaration] of entries(Object.getOwnPropertyDescriptor(document, "types")?.value)) {
		const fields = isTable(declaration) ? Object.getOwnPropertyDescriptor(declaration, "fields")?.value : undefined;
		scan({ path: `types.${type}.fields`, kind: "field" }, fields);
		for (const [field, fieldDeclaration] of entries(fields)) {
			const values = isTable(fieldDeclaration)
				? Object.getOwnPropertyDescriptor(fieldDeclaration, "values")?.value
				: undefined;
			scan({ path: `types.${type}.fields.${field}.values`, kind: "value" }, values);
		}
	}
	return found;
};

/**
 * Reads the config file at `file` as TOML and fails with a {@link BundleSetConfigError} (exit 64) when a name-keyed table
 * holds a reserved name; the error names every one found. A file that cannot be read or parsed is left to the loader that reads it for real.
 *
 * @public
 */
export const refuseReservedNames = (file: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const text = yield* fs.readFileString(file).pipe(Effect.option);
		if (Option.isNone(text)) return;
		const document = yield* TomlCodec.parse(text.value).pipe(Effect.option);
		if (Option.isNone(document)) return;
		const found = reservedNames(document.value);
		if (found.length === 0) return;
		// Every reserved name in the file, once: fixing the first alone would only surface the next on the next run.
		return yield* new BundleSetConfigError({
			reason: `${file}: ${found.map((f) => `the name "${f.name}" cannot be used for a ${f.kind}`).join("; ")} (config merging drops keys with this name); rename ${found.length === 1 ? "it" : "each"}`,
			declarations: found.map((f) => `[${f.table}.${f.name}]`),
		});
	});
