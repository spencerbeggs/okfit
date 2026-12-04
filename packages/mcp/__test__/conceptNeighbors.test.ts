import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { ConceptSummary } from "../src/index.js";
import { copyFixtureProject, copyMountedSetProject } from "./utils/fixtureProject.js";
import { makeHarness } from "./utils/harness.js";
import { assertConceptNotFound } from "./utils/notFound.js";

interface Neighbor {
	readonly id: string;
	readonly kind: "concept" | "file" | "missing";
	readonly summary: ConceptSummary | null;
}
interface NeighborsResult {
	readonly outgoing: ReadonlyArray<Neighbor>;
	readonly incoming: ReadonlyArray<Neighbor>;
}

interface CrossBundle {
	readonly written: string;
	readonly bundle: string | null;
	readonly id: string | null;
	readonly state: string;
}

const neighbors = (id: string) =>
	Effect.gen(function* () {
		const root = yield* copyFixtureProject("project");
		const harness = yield* makeHarness(root);
		yield* harness.initialize;
		return yield* harness.callTool("concept_neighbors", { id });
	});

describe("concept_neighbors", () => {
	it.effect("splits outgoing and incoming neighbours correctly", () =>
		Effect.gen(function* () {
			const data = (yield* neighbors("metrics/revenue")).structuredContent as NeighborsResult;
			assert.ok(data.outgoing.some((n) => n.id === "policies/revenue-recognition"));
			assert.ok(data.incoming.every((n) => !data.outgoing.some((o) => o.id === n.id && o.kind === "missing")));
			assert.ok(data.incoming.length > 0);
		}).pipe(Effect.scoped),
	);

	it.effect("a concept-kind neighbour carries a full summary", () =>
		Effect.gen(function* () {
			const data = (yield* neighbors("metrics/revenue")).structuredContent as NeighborsResult;
			const conceptNeighbor = data.outgoing.find((n) => n.kind === "concept");
			assert.ok(conceptNeighbor !== undefined);
			assert.ok(conceptNeighbor?.summary !== null);
			assert.strictEqual(conceptNeighbor?.summary?.id, conceptNeighbor?.id);
			assert.ok((conceptNeighbor?.summary?.title.length ?? 0) > 0);
			assert.isString(conceptNeighbor?.summary?.tier);
			assert.isString(conceptNeighbor?.summary?.integrity);
			assert.isBoolean(conceptNeighbor?.summary?.stale);
		}).pipe(Effect.scoped),
	);

	it.effect("a human-verified neighbour reads drifted (unbound fixture verification)", () =>
		Effect.gen(function* () {
			const data = (yield* neighbors("metrics/revenue")).structuredContent as NeighborsResult;
			const policy = data.outgoing.find((n) => n.id === "policies/revenue-recognition");
			assert.strictEqual(policy?.summary?.integrity, "drifted");
		}).pipe(Effect.scoped),
	);

	it.effect("a missing-kind neighbour carries a null summary and stays visible", () =>
		Effect.gen(function* () {
			const data = (yield* neighbors("metrics/churn")).structuredContent as NeighborsResult;
			const dangling = data.outgoing.find((n) => n.kind === "missing");
			assert.ok(dangling !== undefined);
			assert.strictEqual(dangling?.summary, null);
		}).pipe(Effect.scoped),
	);

	// A typed tool failure never carries `structuredContent` on the wire under
	// `failureMode: "error"` (B1's ruling, progress.md): only `error.message`
	// reaches `tools/call`'s `content[0].text`, so this asserts on the wire
	// text rather than on `structuredContent._tag`. This is the discriminating
	// case: `LinkGraph.successors`/`.predecessors` themselves return `[]` for
	// an unknown id, so a handler that skipped the lookup would return two
	// empty arrays and silently hide a caller mistake.
	it.effect("answers the ConceptNotFound envelope for an unknown id rather than returning empty arrays", () =>
		Effect.gen(function* () {
			assertConceptNotFound(yield* neighbors("metrics/nope"), {
				id: "metrics/nope",
				reason: "not-a-concept",
				messageIncludes: '"metrics/nope"',
			});
		}).pipe(Effect.scoped),
	);

	it.effect("a single-bundle project answers cross_bundle: [] and its other fields as before", () =>
		Effect.gen(function* () {
			const data = (yield* neighbors("metrics/revenue")).structuredContent as NeighborsResult & {
				readonly cross_bundle: ReadonlyArray<unknown>;
			};
			assert.deepStrictEqual(data.cross_bundle, []);
			assert.ok(data.outgoing.length > 0);
		}).pipe(Effect.scoped),
	);

	it.effect("names the concept's references into the other bundles, state verbatim", () =>
		Effect.gen(function* () {
			const root = yield* copyMountedSetProject();
			const harness = yield* makeHarness(root);
			yield* harness.initialize;
			const data = (yield* harness.callTool("concept_neighbors", { bundle: "api", id: "endpoints/orders" }))
				.structuredContent as { readonly bundle: string; readonly cross_bundle: ReadonlyArray<CrossBundle> };
			assert.strictEqual(data.bundle, "api");
			assert.deepStrictEqual(
				[...data.cross_bundle].sort((a, b) => a.written.localeCompare(b.written)),
				[
					{ written: "elsewhere:guide.md", bundle: null, id: null, state: "not-mounted" },
					{ written: "phantom:decisions/gone.md", bundle: "ghost", id: null, state: "missing" },
					{ written: "shared:metrics/nope.md", bundle: "infra", id: null, state: "missing" },
					{ written: "shared:metrics/uptime.md", bundle: "infra", id: "metrics/uptime", state: "concept" },
				],
			);
		}).pipe(Effect.scoped),
	);

	it.effect("a bundle the call cannot choose is data, and a concept with no references lists none", () =>
		Effect.gen(function* () {
			const root = yield* copyMountedSetProject();
			const harness = yield* makeHarness(root);
			yield* harness.initialize;
			const refused = yield* harness.callTool("concept_neighbors", { bundle: "nope", id: "x" });
			assert.isNotTrue(refused.isError === true);
			assert.strictEqual((refused.structuredContent as { ok: boolean }).ok, false);
			const plain = (yield* harness.callTool("concept_neighbors", { bundle: "api", id: "decisions/shared" }))
				.structuredContent as { readonly cross_bundle: ReadonlyArray<unknown> };
			assert.deepStrictEqual(plain.cross_bundle, []);
		}).pipe(Effect.scoped),
	);
});
