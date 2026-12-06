import { assert, describe, it } from "@effect/vitest";
import * as FactGraph from "../../src/facts/FactGraph.js";
import { RUN_CAP } from "../utils/factGraph.js";

/** A small seeded generator, so a failure names a seed that replays it. */
const random = (seed: number) => () => {
	seed = (seed * 1664525 + 1013904223) % 4294967296;
	return seed / 4294967296;
};

const FACTS = 12;

/** Edge densities of the random graphs: sparse ones make a loop with a few edges, dense ones make several at once. */
const DENSITIES = [0.08, 0.12, 0.2, 0.3] as const;

/**
 * Fact `i` reads fact `j` when the source `edge:i:j` is on, so a commit that flips edges makes and breaks loops
 * between memoized facts in every shape. Each compute stops reading past {@link RUN_CAP} runs: a loop that never
 * settles ends in a failed assertion, not a hang.
 */
const build = (edges: ReadonlyArray<boolean>, runs: Array<number>) => {
	const g = FactGraph.make();
	const sources = edges.map((on, index) => g.source(`edge:${Math.floor(index / FACTS)}:${index % FACTS}`, on));
	const facts: Array<FactGraph.Fact<number>> = [];
	for (let i = 0; i < FACTS; i++) {
		facts.push(
			g.fact(`x${i}`, (read) => {
				runs[i] = (runs[i] ?? 0) + 1;
				if ((runs[i] ?? 0) > RUN_CAP) return 0;
				let sum = i + 1;
				for (let j = 0; j < FACTS; j++) {
					if (read(sources[i * FACTS + j] as FactGraph.Source<boolean>))
						sum += read(facts[j] as FactGraph.Fact<number>);
				}
				return sum % 1000;
			}),
		);
	}
	return { g, sources, facts };
};

describe("FactGraph loop detection against a fresh graph", () => {
	it("after every random commit, each fact is a success or a failure exactly as in a graph built from scratch", () => {
		let failures = 0;
		for (let seed = 1; seed <= 2000; seed++) {
			const next = random(seed);
			const edges = Array.from({ length: FACTS * FACTS }, () => next() < DENSITIES[seed % DENSITIES.length]);
			const runs: Array<number> = [];
			const live = build(edges, runs);
			for (const fact of live.facts) live.g.get(fact);
			for (let step = 0; step < 25; step++) {
				const changes: Array<FactGraph.Change> = [];
				for (let flips = 1 + Math.floor(next() * 3); flips > 0; flips--) {
					const index = Math.floor(next() * edges.length);
					edges[index] = !edges[index];
					changes.push(FactGraph.set(live.sources[index] as FactGraph.Source<boolean>, edges[index] as boolean));
				}
				live.g.commit(changes);
				const fresh = build(edges, []);
				for (let i = 0; i < FACTS; i++) {
					const left = live.g.get(live.facts[i] as FactGraph.Fact<number>);
					const right = fresh.g.get(fresh.facts[i] as FactGraph.Fact<number>);
					const label = `seed ${seed} step ${step} fact ${i}`;
					assert.strictEqual(left._tag, right._tag, label);
					if (left._tag === "Failure") failures++;
					if (left._tag === "Success" && right._tag === "Success")
						assert.strictEqual(left.success, right.success, label);
				}
				assert.isBelow(Math.max(...runs), 100, `seed ${seed} step ${step}: the most runs of one fact`);
				fresh.g.dispose();
			}
			live.g.dispose();
		}
		// Non-vacuity: the random graphs do contain loops.
		assert.isAbove(failures, 1_000);
	}, 60_000);
});
