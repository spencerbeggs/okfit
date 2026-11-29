import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { copyFixtureProject, copyProjectWithSet, copySetOnlyProject } from "./utils/fixtureProject.js";
import { makeHarness } from "./utils/harness.js";

/** Replaces every occurrence of a temp project root, so two copies of one fixture compare equal. */
const scrub = (value: unknown, root: string): unknown => JSON.parse(JSON.stringify(value).split(root).join("<root>"));

/** Two harnesses and a dozen tool calls each: past vitest's 5 s default when the suite runs in parallel. */
const TWO_SERVERS_TIMEOUT = 30_000;

const TOOL_CALLS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
	["describe_vocabulary", {}],
	["list_concepts", {}],
	["get_concept", { id: "metrics/churn" }],
	["concept_neighbors", { id: "metrics/churn" }],
	["stale_report", {}],
	["validate_bundle", {}],
	["apply_migration_fixes", { target: "0.3", dry_run: true }],
];

describe("a project whose config also describes a bundle set", () => {
	it.effect(
		"serves the [bundle] bundle exactly as the same project without the set tables",
		() =>
			Effect.gen(function* () {
				const plainRoot = yield* copyFixtureProject("project");
				const setRoot = yield* copyProjectWithSet;
				const plain = yield* makeHarness(plainRoot);
				const withSet = yield* makeHarness(setRoot);
				yield* plain.initialize;
				yield* withSet.initialize;
				for (const [name, args] of TOOL_CALLS) {
					const expected = yield* plain.callTool(name, args);
					const actual = yield* withSet.callTool(name, args);
					assert.notOk(actual.isError, `${name} must not fail`);
					assert.deepStrictEqual(
						scrub(actual.structuredContent, setRoot),
						scrub(expected.structuredContent, plainRoot),
						name,
					);
				}
				const plainResources = (yield* plain.listResources).map((r) => r.uri);
				const setResources = (yield* withSet.listResources).map((r) => r.uri);
				assert.isAbove(setResources.length, 1);
				assert.deepStrictEqual(setResources, plainResources);
			}).pipe(Effect.scoped),
		TWO_SERVERS_TIMEOUT,
	);
});

describe("a project whose config describes a bundle set with no bundle of its own", () => {
	it.effect("every tool answers its existing refusal, naming the set and the way out", () =>
		Effect.gen(function* () {
			const root = yield* copySetOnlyProject;
			const harness = yield* makeHarness(root);
			yield* harness.initialize;
			for (const [name, args] of TOOL_CALLS) {
				const result = yield* harness.callTool(name, args);
				assert.isTrue(result.isError, `${name} must refuse`);
				const text = result.content[0]?.text ?? "";
				assert.include(text, "bundle set with no bundle of its own", name);
				assert.include(text, "serves one bundle", name);
				assert.include(text, "CLI", name);
				assert.notInclude(text, "/okf", name);
			}
		}).pipe(Effect.scoped),
	);

	it.effect("boots, lists only okf://index, and refuses to read it with the same explanation", () =>
		Effect.gen(function* () {
			const root = yield* copySetOnlyProject;
			const harness = yield* makeHarness(root);
			yield* harness.initialize;
			assert.deepStrictEqual(
				(yield* harness.listResources).map((r) => r.uri),
				["okf://index"],
			);
			const read = yield* harness.sendRequest("resources/read", { uri: "okf://index" });
			assert.include(JSON.stringify(read), "bundle set with no bundle of its own");
		}).pipe(Effect.scoped),
	);
});
