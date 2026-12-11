import { assert, describe, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import type { LoadedBundle } from "../src/Bundle.js";
import { Bundle } from "../src/Bundle.js";
import { Graph, LinkTargets } from "../src/Graph.js";
import { MOUNT, OKF_BUNDLES, okfBundleAtRootPlatform, platform } from "./utils/fixtures.js";
import {
	BROKEN_ROOT,
	BrokenPlatform,
	DOTTED_ROOT,
	DottedPlatform,
	REPEAT_ROOT,
	RepeatPlatform,
} from "./utils/graphSeeds.js";

/** Every edge `fromBundle` holds, as the plain values a document's edges are compared by. */
const graphEdges = (bundle: LoadedBundle) => {
	const graph = Graph.fromBundle(bundle);
	return graph.edges.map((link) => ({
		from: link.from,
		to: link.to,
		kind: Option.getOrUndefined(graph.node(link.to))?.kind,
		data: link.data,
	}));
};

/** The concatenation of every concept's `documentEdges`, in `bundle.concepts` order. */
const documentEdges = (bundle: LoadedBundle) => {
	const targets = Graph.linkTargets(bundle);
	return [...bundle.concepts.values()].flatMap((concept) =>
		Graph.documentEdges(concept, targets).map((link) => ({
			from: link.from,
			to: link.to,
			kind: link.kind,
			data: link.data,
		})),
	);
};

describe("Graph.documentEdges", () => {
	for (const name of OKF_BUNDLES) {
		it.effect(`over every concept equals fromBundle's edges (${name})`, () =>
			Effect.gen(function* () {
				const bundle = yield* Bundle.load({ root: MOUNT });
				assert.isAbove(graphEdges(bundle).length, 0);
				assert.deepStrictEqual(documentEdges(bundle), graphEdges(bundle));
			}).pipe(Effect.provide(okfBundleAtRootPlatform(name))),
		);
	}

	it.effect("over every concept equals fromBundle's edges (broken)", () =>
		Effect.gen(function* () {
			const bundle = yield* Bundle.load({ root: BROKEN_ROOT });
			assert.isAbove(graphEdges(bundle).length, 0);
			assert.deepStrictEqual(documentEdges(bundle), graphEdges(bundle));
		}).pipe(Effect.provide(BrokenPlatform)),
	);

	it.effect("over every concept equals fromBundle's edges (repeat)", () =>
		Effect.gen(function* () {
			const bundle = yield* Bundle.load({ root: REPEAT_ROOT });
			assert.isAbove(graphEdges(bundle).length, 0);
			assert.deepStrictEqual(documentEdges(bundle), graphEdges(bundle));
		}).pipe(Effect.provide(RepeatPlatform)),
	);

	it.effect("over every concept equals fromBundle's edges (dotted name that is also a concept id)", () =>
		Effect.gen(function* () {
			const bundle = yield* Bundle.load({ root: DOTTED_ROOT });
			const edges = graphEdges(bundle);
			assert.deepStrictEqual(
				edges.map((edge) => [edge.from, edge.to, edge.kind]),
				[["a", "v1.2", "concept"]],
			);
			assert.deepStrictEqual(documentEdges(bundle), edges);
			const targets = Graph.linkTargets(bundle);
			const mine = [...bundle.concepts.values()].flatMap((concept) => Graph.documentEdges(concept, targets));
			assert.deepStrictEqual(
				mine.filter((link) => link.kind === "missing"),
				Graph.fromBundle(bundle).dangling(),
			);
		}).pipe(Effect.provide(DottedPlatform)),
	);

	it.effect("dangling edges are the ones whose target is missing", () =>
		Effect.gen(function* () {
			const bundle = yield* Bundle.load({ root: BROKEN_ROOT });
			const targets = Graph.linkTargets(bundle);
			const dangling = Graph.fromBundle(bundle).dangling();
			assert.isAbove(dangling.length, 0);
			for (const concept of bundle.concepts.values()) {
				const mine = Graph.documentEdges(concept, targets)
					.filter((link) => link.kind === "missing")
					.map(({ from, to, data }) => ({ from, to, data }));
				assert.deepStrictEqual(
					mine,
					dangling.filter((link) => link.from === concept.id),
				);
			}
		}).pipe(Effect.provide(BrokenPlatform)),
	);
});

const MOUNT_FILES = (paragraph: string, heading: string) => ({
	[`${MOUNT}/index.md`]: "# Root\n",
	[`${MOUNT}/a.md`]: `---\ntype: Note\n---\n\n# A\n\n${paragraph}\n\n[b](b.md#${heading.toLowerCase()})\n`,
	[`${MOUNT}/b.md`]: `---\ntype: Note\n---\n\n# ${heading}\n\nbody\n`,
});

const targetsFor = (paragraph: string, heading: string) =>
	Effect.map(Bundle.load({ root: MOUNT }), Graph.linkTargets).pipe(
		Effect.provide(platform(MOUNT_FILES(paragraph, heading))),
	);

describe("LinkTargets", () => {
	it.effect("holds files, concepts, the root fallback and per-concept heading slugs", () =>
		Effect.gen(function* () {
			const targets = yield* targetsFor("prose", "Bee");
			assert.deepStrictEqual([...targets.files].sort(), ["a.md", "b.md", "index.md"]);
			assert.deepStrictEqual([...targets.concepts].sort(), ["a", "b"]);
			assert.isTrue(targets.rootFallback);
			assert.deepStrictEqual(targets.slugs.get("b"), ["bee"]);
		}),
	);

	it.effect("equals ignores prose edits and sees heading edits", () =>
		Effect.gen(function* () {
			const base = yield* targetsFor("one paragraph", "Bee");
			const prose = yield* targetsFor("a different paragraph", "Bee");
			const heading = yield* targetsFor("one paragraph", "Wasp");
			assert.isTrue(LinkTargets.equals(base, prose));
			assert.isFalse(LinkTargets.equals(base, heading));
		}),
	);

	it("equals sees path, concept and fallback changes", () => {
		const base = {
			files: new Set(["a.md"]),
			concepts: new Set(["a"]),
			rootFallback: false,
			slugs: new Map([["a", ["x"]]]),
		};
		assert.isTrue(LinkTargets.equals(base, { ...base, files: new Set(["a.md"]), slugs: new Map([["a", ["x"]]]) }));
		assert.isFalse(LinkTargets.equals(base, { ...base, files: new Set(["a.md", "b.png"]) }));
		assert.isFalse(LinkTargets.equals(base, { ...base, files: new Set(["c.md"]) }));
		assert.isFalse(LinkTargets.equals(base, { ...base, concepts: new Set<string>() }));
		assert.isFalse(LinkTargets.equals(base, { ...base, rootFallback: true }));
		assert.isFalse(LinkTargets.equals(base, { ...base, slugs: new Map([["a", ["x", "y"]]]) }));
		assert.isFalse(LinkTargets.equals(base, { ...base, slugs: new Map([["b", ["x"]]]) }));
		assert.isFalse(LinkTargets.equals(base, { ...base, slugs: new Map() }));
	});
});
