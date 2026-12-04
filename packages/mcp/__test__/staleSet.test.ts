import { chmod } from "node:fs/promises";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { cliStaleSetReport } from "./utils/engineReport.js";
import { copyMountedSetProject } from "./utils/fixtureProject.js";
import { makeHarness } from "./utils/harness.js";

const NOW = "2030-01-01T00:00:00Z";

type Structured = Record<string, unknown> & {
	readonly bundle?: string;
	readonly items?: ReadonlyArray<{ readonly id: string; readonly bundle?: string }>;
	readonly bundles?: ReadonlyArray<{ readonly name: string }>;
};

const call = (root: string, args: Record<string, unknown>) =>
	Effect.gen(function* () {
		const harness = yield* makeHarness(root);
		yield* harness.initialize;
		return yield* harness.callTool("stale_report", args);
	});

describe("stale_report over a bundle set", () => {
	it.effect("all: true groups by bundle in the shape `okfit stale --format json` prints", () =>
		Effect.gen(function* () {
			const root = yield* copyMountedSetProject();
			const result = yield* call(root, { all: true, now: NOW });
			assert.notOk(result.isError);
			const got = result.structuredContent as Structured;
			assert.isUndefined(got.ok);
			assert.strictEqual(got.producer, "@okfit/mcp");
			const { okfit_version: _v, producer: _p, distribution: _d, ...rest } = got;
			assert.deepStrictEqual(rest, yield* cliStaleSetReport(root, NOW));
			assert.isAbove((got.bundles ?? []).length, 1);
			// control: every item names a bundle, and more than one bundle has items
			const items = got.items ?? [];
			assert.isAbove(items.length, 0);
			assert.isTrue(items.every((item) => item.bundle !== undefined));
		}).pipe(Effect.scoped),
	);

	it.effect("a named bundle's report names it", () =>
		Effect.gen(function* () {
			const root = yield* copyMountedSetProject();
			const result = yield* call(root, { bundle: "api", now: NOW });
			assert.notOk(result.isError);
			assert.strictEqual((result.structuredContent as Structured).bundle, "api");
		}).pipe(Effect.scoped),
	);

	it.effect("all with bundle is ConflictingInputs on the success channel", () =>
		Effect.gen(function* () {
			const root = yield* copyMountedSetProject();
			const result = yield* call(root, { all: true, bundle: "api" });
			assert.notOk(result.isError);
			const got = result.structuredContent as { readonly ok?: boolean; readonly error?: { readonly _tag: string } };
			assert.strictEqual(got.ok, false);
			assert.strictEqual(got.error?._tag, "ConflictingInputs");
		}).pipe(Effect.scoped),
	);

	it.effect("all: true with a present bundle that fails to load is a refused call naming it", () =>
		Effect.gen(function* () {
			const root = yield* copyMountedSetProject();
			const locked = `${root}/mounts/notes/api/endpoints/orders.md`;
			yield* Effect.promise(() => chmod(locked, 0));
			yield* Effect.addFinalizer(() => Effect.promise(() => chmod(locked, 0o755)));
			const result = yield* call(root, { all: true, now: NOW });
			assert.isTrue(result.isError);
			assert.include(result.content[0]?.text ?? "", 'bundle "api"');
		}).pipe(Effect.scoped),
	);
});
