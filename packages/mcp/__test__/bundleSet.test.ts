import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import {
	copyCheckoutBundleProject,
	copyFixtureProject,
	copyProjectWithSet,
	copySetOnlyProject,
	listTree,
} from "./utils/fixtureProject.js";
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

describe("the [bundle] bundle is held to the checkout boundary like the CLI's set", () => {
	it.effect("a [bundle] path through a checkout's link out is refused by every tool and nothing outside is read", () =>
		Effect.gen(function* () {
			const { root, outside } = yield* copyCheckoutBundleProject("leaves");
			const before = yield* listTree(outside);
			const harness = yield* makeHarness(root);
			yield* harness.initialize;
			for (const [name, args] of [...TOOL_CALLS, ["apply_migration_fixes", { target: "0.3" }] as const]) {
				const result = yield* harness.callTool(name, args);
				assert.isTrue(result.isError, `${name} must refuse`);
				const text = result.content[0]?.text ?? "";
				assert.include(text, "leaves the checkout", name);
				assert.include(text, 'checkout "shared"', name);
				assert.notInclude(text, "churn", name);
			}
			const read = yield* harness.sendRequest("resources/read", { uri: "okf://index" });
			assert.include(JSON.stringify(read), "leaves the checkout");
			assert.deepStrictEqual(yield* listTree(outside), before);
		}).pipe(Effect.scoped),
	);

	it.effect("a [bundle] in a read checkout is served, and the write tool refuses it unless it is a dry run", () =>
		Effect.gen(function* () {
			const { root } = yield* copyCheckoutBundleProject("read");
			const harness = yield* makeHarness(root);
			yield* harness.initialize;
			const listed = yield* harness.callTool("list_concepts", {});
			assert.notOk(listed.isError, listed.content[0]?.text);
			const dry = yield* harness.callTool("apply_migration_fixes", { target: "0.3", dry_run: true });
			assert.notOk(dry.isError, dry.content[0]?.text);
			const write = yield* harness.callTool("apply_migration_fixes", { target: "0.3" });
			assert.isTrue(write.isError);
			assert.include(write.content[0]?.text ?? "", "read-only");
			assert.include(write.content[0]?.text ?? "", "no file was written");
		}).pipe(Effect.scoped),
	);
});
