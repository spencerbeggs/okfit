import type { MalformedStaleAfter, StaleConcept } from "@okfit/core";
import { DateTime, Schema } from "effect";
import { ENGINE_VERSION } from "../version.js";
import type { Distribution } from "./distribution.js";
import { DistributionField } from "./distribution.js";
import { JsonBundle, JsonConfigSource, SetDiagnosticsField, copyConfigSources } from "./json.js";

/** One entry of the `items` array. @public */
export const StaleItem = Schema.Struct({
	id: Schema.String,
	stale_after: Schema.String,
	days_past: Schema.Number,
	/** The bundle the concept is in; absent from an envelope built without a bundle set. */
	bundle: Schema.optionalKey(Schema.String),
});
/** @public */
export type StaleItem = typeof StaleItem.Type;

/** One entry of the `malformed` array: a concept whose `stale_after` is present but unreadable (OKF 0.3 section 5.5). @public */
export const MalformedStaleItem = Schema.Struct({
	id: Schema.String,
	/** The `stale_after` value as written. */
	stale_after: Schema.String,
	/** The bundle the concept is in; absent from an envelope built without a bundle set. */
	bundle: Schema.optionalKey(Schema.String),
});
/** @public */
export type MalformedStaleItem = typeof MalformedStaleItem.Type;

/** @public */
export const StaleSummary = Schema.Struct({
	concepts: Schema.Number,
	stale: Schema.Number,
	malformed: Schema.Number,
});
/** @public */
export type StaleSummary = typeof StaleSummary.Type;

/**
 * `okfit stale --format json`'s envelope, schema 1, snake_case — the same
 * convention as `render/json.ts`'s `JsonEnvelope`. `as_of` and each item's
 * `stale_after` are `DateTime.formatIso` strings (mirrors
 * `packages/mcp/src/tools/staleReport.ts`). `stale` is always `0` (the
 * report never fails a run).
 *
 * @public
 */
export const StaleEnvelope = Schema.Struct({
	schema: Schema.Literal(1),
	/** The findings of the set itself, when it has some (see `SetDiagnosticsField`). */
	diagnostics: SetDiagnosticsField,
	okfit_version: Schema.String,
	engine_version: Schema.String,
	producer: Schema.String,
	distribution: DistributionField,
	okf_version: Schema.NullOr(Schema.String),
	root: Schema.String,
	profile: Schema.NullOr(Schema.String),
	as_of: Schema.String,
	summary: StaleSummary,
	items: Schema.Array(StaleItem),
	malformed: Schema.Array(MalformedStaleItem),
	/** Every bundle of the run, in order. Absent from an envelope built without a bundle set. */
	bundles: Schema.optionalKey(Schema.Array(JsonBundle)),
	/** The config files that were loaded. Absent from an envelope built without a bundle set. */
	config_sources: Schema.optionalKey(Schema.Array(JsonConfigSource)),
});
/** @public */
export type StaleEnvelope = typeof StaleEnvelope.Type;

/**
 * Build the envelope. `items` is `Derive.staleReport`'s output verbatim
 * (already sorted by id); this just reshapes it to snake_case and formats
 * the two `DateTime.Utc` fields.
 *
 * @public
 */
export const staleEnvelope = (input: {
	readonly okfitVersion: string;
	readonly producer: string;
	readonly okfVersion: string | null;
	readonly root: string;
	readonly profile: string | null;
	readonly now: DateTime.Utc;
	readonly concepts: number;
	readonly items: ReadonlyArray<StaleConcept>;
	/** `Derive.malformedStaleAfter`'s output, listed apart from `items` so every item keeps its shape. */
	readonly malformed: ReadonlyArray<MalformedStaleAfter>;
	readonly distribution?: Distribution;
}): StaleEnvelope => ({
	schema: 1,
	okfit_version: input.okfitVersion,
	engine_version: ENGINE_VERSION,
	producer: input.producer,
	distribution: input.distribution ?? null,
	okf_version: input.okfVersion,
	root: input.root,
	profile: input.profile,
	as_of: DateTime.formatIso(input.now),
	summary: { concepts: input.concepts, stale: input.items.length, malformed: input.malformed.length },
	items: input.items.map((item) => ({
		id: item.id,
		stale_after: DateTime.formatIso(item.staleAfter),
		days_past: item.daysPast,
	})),
	malformed: input.malformed.map((entry) => ({ id: entry.id, stale_after: entry.raw })),
});

/**
 * The stale envelope of a run over a bundle set: each bundle's items and malformed values carry their `bundle`, in the
 * order of the run, and the envelope lists the `bundles` and the `config_sources`. The summary adds up the bundles.
 *
 * @public
 */
export const staleSetEnvelope = (input: {
	readonly okfitVersion: string;
	readonly producer: string;
	readonly okfVersion: string | null;
	readonly root: string;
	readonly profile: string | null;
	readonly now: DateTime.Utc;
	readonly perBundle: ReadonlyArray<{
		readonly bundle: string;
		readonly concepts: number;
		readonly items: ReadonlyArray<StaleConcept>;
		readonly malformed: ReadonlyArray<MalformedStaleAfter>;
	}>;
	readonly bundles: ReadonlyArray<JsonBundle>;
	readonly configSources: ReadonlyArray<JsonConfigSource>;
	readonly distribution?: Distribution;
}): StaleEnvelope => {
	const items = input.perBundle.flatMap(({ bundle, items: found }) =>
		found.map((item) => ({
			id: item.id,
			stale_after: DateTime.formatIso(item.staleAfter),
			days_past: item.daysPast,
			bundle,
		})),
	);
	const malformed = input.perBundle.flatMap(({ bundle, malformed: found }) =>
		found.map((entry) => ({ id: entry.id, stale_after: entry.raw, bundle })),
	);
	return {
		schema: 1,
		okfit_version: input.okfitVersion,
		engine_version: ENGINE_VERSION,
		producer: input.producer,
		distribution: input.distribution ?? null,
		okf_version: input.okfVersion,
		root: input.root,
		profile: input.profile,
		as_of: DateTime.formatIso(input.now),
		summary: {
			concepts: input.perBundle.reduce((n, b) => n + b.concepts, 0),
			stale: items.length,
			malformed: malformed.length,
		},
		items,
		malformed,
		bundles: input.bundles,
		config_sources: copyConfigSources(input.configSources),
	};
};
