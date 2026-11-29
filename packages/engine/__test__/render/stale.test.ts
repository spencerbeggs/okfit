import { assert, describe, it } from "@effect/vitest";
import type { ConceptId, StaleConcept } from "@okfit/core";
import { DateTime, Effect, Schema } from "effect";
import { StaleEnvelope, staleEnvelope, staleSetEnvelope } from "../../src/render/stale.js";
import { ENGINE_VERSION } from "../../src/version.js";

const staleConcept = (id: string, staleAfter: string, daysPast: number): StaleConcept => ({
	id: id as ConceptId,
	staleAfter: DateTime.makeUnsafe(staleAfter),
	daysPast,
});

describe("staleEnvelope", () => {
	it.effect("builds a fully specified envelope, deepStrictEqual, snake_case, ISO-formatted dates", () =>
		Effect.sync(() => {
			const now = DateTime.makeUnsafe("2026-09-13T00:00:00Z");
			const built = staleEnvelope({
				okfitVersion: "1.2.3",
				producer: "okfit",
				okfVersion: "0.2",
				root: "/repo/okf",
				profile: "software-project",
				now,
				concepts: 10,
				items: [staleConcept("decisions/old", "2026-08-01T00:00:00Z", 43)],
				malformed: [],
			});
			assert.deepStrictEqual(built, {
				schema: 1,
				okfit_version: "1.2.3",
				engine_version: ENGINE_VERSION,
				producer: "okfit",
				distribution: null,
				okf_version: "0.2",
				root: "/repo/okf",
				profile: "software-project",
				as_of: "2026-09-13T00:00:00.000Z",
				summary: { concepts: 10, stale: 1, malformed: 0 },
				items: [{ id: "decisions/old", stale_after: "2026-08-01T00:00:00.000Z", days_past: 43 }],
				malformed: [],
			});
		}),
	);

	it.effect("summary.stale is 0 and items is [] for an empty report", () =>
		Effect.sync(() => {
			const now = DateTime.makeUnsafe("2026-09-13T00:00:00Z");
			const built = staleEnvelope({
				okfitVersion: "1.2.3",
				producer: "okfit",
				okfVersion: "0.2",
				root: "/repo/okf",
				profile: null,
				now,
				concepts: 4,
				items: [],
				malformed: [],
			});
			assert.strictEqual(built.summary.stale, 0);
			assert.deepStrictEqual(built.items, []);
			assert.isNull(built.profile);
		}),
	);

	it.effect("Schema.encodeSync(StaleEnvelope) round-trips through Schema.decodeUnknownSync", () =>
		Effect.sync(() => {
			const now = DateTime.makeUnsafe("2026-09-13T00:00:00Z");
			const built = staleEnvelope({
				okfitVersion: "1.2.3",
				producer: "okfit",
				okfVersion: "0.2",
				root: "/repo/okf",
				profile: "software-project",
				now,
				concepts: 2,
				items: [staleConcept("a", "2026-08-01T00:00:00Z", 1)],
				malformed: [],
			});
			const encoded = Schema.encodeSync(StaleEnvelope)(built);
			const decoded = Schema.decodeUnknownSync(StaleEnvelope)(encoded);
			assert.deepStrictEqual(decoded, built);
		}),
	);

	it.effect("carries engine_version === ENGINE_VERSION and echoes a given distribution", () =>
		Effect.sync(() => {
			const now = DateTime.makeUnsafe("2026-09-13T00:00:00Z");
			const built = staleEnvelope({
				okfitVersion: "1.2.3",
				producer: "okfit",
				okfVersion: "0.2",
				root: "/repo/okf",
				profile: null,
				now,
				concepts: 0,
				items: [],
				malformed: [],
				distribution: { name: "@okfit/plugin", version: "0.3.7" },
			});
			assert.strictEqual(built.engine_version, ENGINE_VERSION);
			assert.deepStrictEqual(built.distribution, { name: "@okfit/plugin", version: "0.3.7" });
		}),
	);

	it.effect("reports okf_version: null for a bundle that declares none, and the envelope still decodes", () =>
		Effect.sync(() => {
			const base = {
				okfitVersion: "1.2.3",
				producer: "okfit",
				root: "/repo/okf",
				profile: null,
				now: DateTime.makeUnsafe("2026-09-13T00:00:00Z"),
				concepts: 0,
				items: [],
				malformed: [],
			} as const;
			const none = staleEnvelope({ ...base, okfVersion: null });
			assert.strictEqual(none.okf_version, null);
			const wire: unknown = JSON.parse(JSON.stringify(Schema.encodeSync(StaleEnvelope)(none)));
			assert.deepStrictEqual(Schema.decodeUnknownSync(StaleEnvelope)(wire), none);
			// control: a declared version is carried through unchanged
			assert.strictEqual(staleEnvelope({ ...base, okfVersion: "0.3" }).okf_version, "0.3");
		}),
	);

	it.effect("lists malformed stale_after values apart from items, with the raw text, and counts them", () =>
		Effect.sync(() => {
			const base = {
				okfitVersion: "1.2.3",
				producer: "okfit",
				okfVersion: "0.3",
				root: "/repo/okf",
				profile: null,
				now: DateTime.makeUnsafe("2026-09-13T00:00:00Z"),
				concepts: 3,
				items: [staleConcept("a", "2026-08-01T00:00:00Z", 43)],
			} as const;
			const built = staleEnvelope({
				...base,
				malformed: [
					{ id: "b" as ConceptId, raw: "next tuesday" },
					{ id: "c" as ConceptId, raw: "90" },
				],
			});
			assert.strictEqual(built.summary.malformed, 2);
			assert.strictEqual(built.summary.stale, 1);
			assert.deepStrictEqual(built.malformed, [
				{ id: "b", stale_after: "next tuesday" },
				{ id: "c", stale_after: "90" },
			]);
			assert.deepStrictEqual(built.items, [{ id: "a", stale_after: "2026-08-01T00:00:00.000Z", days_past: 43 }]);
			assert.deepStrictEqual(Schema.decodeUnknownSync(StaleEnvelope)(Schema.encodeSync(StaleEnvelope)(built)), built);
			// control: with none, the array is empty and the count zero
			const none = staleEnvelope({ ...base, malformed: [] });
			assert.deepStrictEqual(none.malformed, []);
			assert.strictEqual(none.summary.malformed, 0);
		}),
	);
});

describe("staleSetEnvelope", () => {
	it.effect(
		"names the bundle on every item and malformed value, adds bundles and config_sources, and sums the run",
		() =>
			Effect.sync(() => {
				const now = DateTime.makeUnsafe("2026-09-13T00:00:00Z");
				const bundle = (name: string) => ({
					name,
					path: name,
					access: "read-write" as const,
					state: "present" as const,
					declared_in: "project" as const,
					concepts: 0,
					okf_version: null,
					profile: null,
				});
				const built = staleSetEnvelope({
					okfitVersion: "1.2.3",
					producer: "okfit",
					okfVersion: null,
					root: "/repo",
					profile: null,
					now,
					perBundle: [
						{
							bundle: "okf",
							concepts: 3,
							items: [staleConcept("a", "2026-08-01T00:00:00Z", 43)],
							malformed: [{ id: "m" as ConceptId, raw: "soon" }],
						},
						{ bundle: "kit", concepts: 2, items: [staleConcept("b", "2026-09-01T00:00:00Z", 12)], malformed: [] },
					],
					bundles: [bundle("okf"), bundle("kit")],
					configSources: [{ path: "/repo/okfit.toml", tier: "project" }],
				});
				assert.deepStrictEqual(
					built.items.map((i) => [i.bundle, i.id]),
					[
						["okf", "a"],
						["kit", "b"],
					],
				);
				assert.deepStrictEqual(built.malformed, [{ id: "m", stale_after: "soon", bundle: "okf" }]);
				assert.deepStrictEqual(built.summary, { concepts: 5, stale: 2, malformed: 1 });
				assert.deepStrictEqual(built.config_sources, [{ path: "/repo/okfit.toml", tier: "project" }]);
				assert.strictEqual(built.bundles?.length, 2);
				// the envelope is a valid StaleEnvelope on the wire
				assert.deepStrictEqual(Schema.decodeUnknownSync(StaleEnvelope)(Schema.encodeSync(StaleEnvelope)(built)), built);
			}),
	);
});
