import { assert, describe, it } from "@effect/vitest";
import { FactCycle } from "../../src/facts/errors.js";
import * as FactGraph from "../../src/facts/FactGraph.js";
import { RUN_CAP, macrotask } from "../utils/factGraph.js";
import { testDepth } from "../utils/testDepth.js";

/** A small seeded generator, so a failure names a seed that replays it. */
const random = (seed: number) => () => {
	seed = (seed * 1664525 + 1013904223) % 4294967296;
	return seed / 4294967296;
};

const FACTS = 12;

/**
 * How many seeds each depth walks. Seeds count up from 1 at either depth, so a sample is the first seeds of the full
 * run and a seed in a failure message means the same graph and the same steps at both. The `fast` tier runs the sample;
 * a local run and the `release` tier run all of them (`DEPTH_AWARE_TESTS` in `lib/scripts/test-tiers.ts`).
 */
const SEEDS = { sample: 250, full: 2000 } as const;

/**
 * A test timeout for each depth. The work is the same on every run; only the speed of the machine differs. The full
 * depth takes about 12 s alone and shares a CI runner's cores with the rest of the job, so it gets three times the
 * sample's allowance.
 */
const TIMEOUTS = { sample: 60_000, full: 180_000 } as const;

const DEPTH = testDepth();

/** Edge densities of the random graphs: sparse ones make a loop with a few edges, dense ones make several at once. */
const DENSITIES = [0.08, 0.12, 0.2, 0.3] as const;

/**
 * The most runs of one fact that a commit and the reads after it may make. The most the fuzz has seen is 4, a long way
 * under the hard bound, so a regression the bound would hide still fails here.
 */
const MAX_RUNS_PER_COMMIT = 4;

/** A fact that can throw does so before it reads anything (`early`) or after it has read everything (`late`). */
type Mode = "none" | "early" | "late";

/**
 * Fact `i` reads fact `j` when the source `edge:i:j` is on, so a commit that flips edges makes and breaks loops
 * between memoized facts in every shape. About one fact in ten can throw, switched by its `throw:i` source, so loops
 * form and break while some of their facts are failing. Each compute stops reading past {@link RUN_CAP} runs: a loop
 * that never settles ends in a failed assertion, not a hang.
 */
const build = (
	edges: ReadonlyArray<boolean>,
	modes: ReadonlyArray<Mode>,
	throwing: ReadonlyArray<boolean>,
	runs: Array<number>,
) => {
	const g = FactGraph.make();
	const sources = edges.map((on, index) => g.source(`edge:${Math.floor(index / FACTS)}:${index % FACTS}`, on));
	const throwSources = throwing.map((on, index) => g.source(`throw:${index}`, on));
	const facts: Array<FactGraph.Fact<number>> = [];
	for (let i = 0; i < FACTS; i++) {
		facts.push(
			g.fact(`x${i}`, (read) => {
				runs[i] = (runs[i] ?? 0) + 1;
				if ((runs[i] ?? 0) > RUN_CAP) return 0;
				const mode = modes[i];
				const thrown = () => {
					if (read(throwSources[i] as FactGraph.Source<boolean>)) throw new Error(`x${i} threw`);
				};
				if (mode === "early") thrown();
				let sum = i + 1;
				for (let j = 0; j < FACTS; j++) {
					if (read(sources[i * FACTS + j] as FactGraph.Source<boolean>))
						sum += read(facts[j] as FactGraph.Fact<number>);
				}
				if (mode === "late") thrown();
				return sum % 1000;
			}),
		);
	}
	return { g, sources, throwSources, facts };
};

/**
 * The facts that sit on a loop of the edge set, and the facts that reach one: found by a plain strongly-connected-
 * components pass over the flags, with no help from the graph under test. An `early` thrower that is throwing reads
 * nothing, so it has no edges.
 */
const analyse = (edges: ReadonlyArray<boolean>, modes: ReadonlyArray<Mode>, throwing: ReadonlyArray<boolean>) => {
	const out = (i: number): ReadonlyArray<number> =>
		modes[i] === "early" && throwing[i] === true
			? []
			: Array.from({ length: FACTS }, (_, j) => j).filter((j) => edges[i * FACTS + j] === true);
	const reach = (from: number): Set<number> => {
		const seen = new Set<number>();
		const stack = [from];
		while (stack.length > 0) {
			const node = stack.pop() as number;
			for (const next of out(node)) {
				if (seen.has(next)) continue;
				seen.add(next);
				stack.push(next);
			}
		}
		return seen;
	};
	const reached = Array.from({ length: FACTS }, (_, i) => reach(i));
	// A fact is on a loop exactly when it can reach itself.
	const onLoop = reached.map((set, i) => set.has(i));
	const downstream = reached.map((set) => [...set].some((j) => onLoop[j] === true));
	// A throwing fact in its own cone can fail it with an ordinary error before the loop is read, so the cause of a
	// failure there is not pinned down; elsewhere it is.
	const hasThrower = reached.map((set, i) => [i, ...set].some((j) => modes[j] !== "none" && throwing[j] === true));
	return { onLoop, downstream, hasThrower };
};

describe("FactGraph loop detection against a fresh graph and an independent loop check", () => {
	it(
		"after every random commit, each fact matches a fresh graph, the loop check, and a small recompute budget",
		async () => {
			let failures = 0;
			const bad = { mismatch: 0, oracle: 0, runaway: 0, tripped: 0 };
			let maxRuns = 0;
			let first = "";
			for (let seed = 1; seed <= SEEDS[DEPTH]; seed++) {
				const next = random(seed);
				const density = DENSITIES[seed % DENSITIES.length] as number;
				const edges = Array.from({ length: FACTS * FACTS }, () => next() < density);
				const modes = Array.from({ length: FACTS }, (): Mode => {
					if (next() >= 0.1) return "none";
					return next() < 0.5 ? "early" : "late";
				});
				const throwing = modes.map(() => false);
				const throwers = modes.flatMap((mode, i) => (mode === "none" ? [] : [i]));
				const runs: Array<number> = [];
				const live = build(edges, modes, throwing, runs);
				for (const fact of live.facts) live.g.get(fact);
				for (let step = 0; step < 25; step++) {
					const changes: Array<FactGraph.Change> = [];
					for (let flips = 1 + Math.floor(next() * 3); flips > 0; flips--) {
						if (throwers.length > 0 && next() < 0.25) {
							const i = throwers[Math.floor(next() * throwers.length)] as number;
							throwing[i] = !throwing[i];
							changes.push(FactGraph.set(live.throwSources[i] as FactGraph.Source<boolean>, throwing[i] as boolean));
						} else {
							const index = Math.floor(next() * edges.length);
							edges[index] = !edges[index];
							changes.push(FactGraph.set(live.sources[index] as FactGraph.Source<boolean>, edges[index] as boolean));
						}
					}
					runs.length = 0;
					live.g.commit(changes);
					const results = live.facts.map((fact) => live.g.get(fact));
					const most = runs.reduce((top, count) => Math.max(top, count), 0);
					maxRuns = Math.max(maxRuns, most);
					const fresh = build(edges, modes, throwing, []);
					const { onLoop, downstream, hasThrower } = analyse(edges, modes, throwing);
					const note = (kind: keyof typeof bad, label: string) => {
						bad[kind]++;
						if (first === "") first = `${kind}: seed ${seed} step ${step} ${label}`;
					};
					if (most > MAX_RUNS_PER_COMMIT) note("runaway", "runs");
					for (let i = 0; i < FACTS; i++) {
						const left = results[i] as (typeof results)[number];
						const right = fresh.g.get(fresh.facts[i] as FactGraph.Fact<number>);
						const label = `fact ${i}`;
						if (left._tag !== right._tag) note("mismatch", label);
						if (left._tag === "Success" && right._tag === "Success" && left.success !== right.success) {
							note("mismatch", `${label} value`);
						}
						if (left._tag === "Failure") failures++;
						const cycle = left._tag === "Failure" && left.failure.cause instanceof FactCycle;
						// The bound is a safety net: it must never be what ends a loop here.
						if (
							left._tag === "Failure" &&
							left.failure.cause instanceof FactCycle &&
							left.failure.cause.path.length === 1
						) {
							note("tripped", label);
						}
						if (!downstream[i] && cycle) note("oracle", `${label} has a cycle cause outside every loop`);
						if (onLoop[i] && !hasThrower[i] && !cycle)
							note("oracle", `${label} is on a loop and is not a cycle failure`);
					}
					fresh.g.dispose();
				}
				live.g.dispose();
				// A source is held by a mount so `removeSource` can release it, and the registry schedules one removal task per
				// node: a turn per seed lets those run, where a loop that never yields would queue millions of them.
				await macrotask();
			}
			assert.deepStrictEqual(bad, { mismatch: 0, oracle: 0, runaway: 0, tripped: 0 }, first);
			assert.isAtMost(maxRuns, MAX_RUNS_PER_COMMIT);
			// Non-vacuity: the random graphs do contain loops.
			assert.isAbove(failures, SEEDS[DEPTH] / 2);
		},
		TIMEOUTS[DEPTH],
	);
});
