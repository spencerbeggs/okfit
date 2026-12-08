import { assert, describe, it } from "@effect/vitest";
import { Git } from "@effected/git";
import { GitHistory } from "@okfit/profiles";
import { Effect, Layer, Option } from "effect";
import { isBundleRefusal } from "../src/internal/bundleRefusal.js";
import { loadContext, loadContextWithReferences, loadOwnContext } from "../src/internal/servedSet.js";
import { copyMountedSetProject } from "./utils/fixtureProject.js";
import { PlatformLayer } from "./utils/harness.js";

const ServicesLayer = Layer.mergeAll(
	PlatformLayer,
	Git.layer.pipe(Layer.provide(PlatformLayer)),
	GitHistory.layer.pipe(Layer.provide(PlatformLayer)),
);

const ALL_FIVE = ["api", "broken", "ghost", "infra", "okf"];

describe("loadContext: choosing one bundle of the set", () => {
	it.effect("an unnamed call is the project's own bundle", () =>
		Effect.gen(function* () {
			const root = yield* copyMountedSetProject();
			const ctx = yield* loadContext(root, undefined);
			if (isBundleRefusal(ctx)) return assert.fail("expected a context");
			assert.strictEqual(ctx.name, "okf");
			assert.strictEqual(ctx.access, "read-write");
			assert.isTrue(ctx.bundleRoot.endsWith("/okf"));
		}).pipe(Effect.provide(ServicesLayer), Effect.scoped),
	);

	it.effect("a named mounted bundle carries its checkout's access and root", () =>
		Effect.gen(function* () {
			const root = yield* copyMountedSetProject();
			const infra = yield* loadContext(root, "infra");
			if (isBundleRefusal(infra)) return assert.fail("expected a context");
			assert.strictEqual(infra.access, "read");
			assert.isTrue(infra.bundleRoot.endsWith("knowledge/infra"));
			const api = yield* loadContext(root, "api");
			if (isBundleRefusal(api)) return assert.fail("expected a context");
			assert.strictEqual(api.access, "read-write");
		}).pipe(Effect.provide(ServicesLayer), Effect.scoped),
	);

	it.effect("a bundle that is absent, unreadable or not declared is an envelope naming every declared bundle", () =>
		Effect.gen(function* () {
			const root = yield* copyMountedSetProject();
			const expected: ReadonlyArray<readonly [string, string]> = [
				["ghost", "BundleNotMounted"],
				["broken", "BundleInvalid"],
				["nope", "UnknownBundle"],
				["", "UnknownBundle"],
				[" infra", "UnknownBundle"],
				["Infra", "UnknownBundle"],
				["infra:decisions/shared", "UnknownBundle"],
			];
			for (const [name, tag] of expected) {
				const result = yield* loadContext(root, name);
				if (!isBundleRefusal(result)) return assert.fail(`${JSON.stringify(name)} must be refused`);
				assert.strictEqual(result.error._tag, tag, name);
				const { error } = result;
				if (error._tag === "BundleNotMounted") assert.strictEqual(error.checkout, "knowledge");
				if (error._tag === "BundleInvalid") assert.isAbove(error.issues.length, 0);
				if (error._tag === "UnknownBundle") {
					assert.deepStrictEqual(error.bundles.toSorted(), ALL_FIVE, name);
				}
				assert.isAbove(error.remediation.hint.length, 0);
			}
		}).pipe(Effect.provide(ServicesLayer), Effect.scoped),
	);

	it.effect("with no bundle of its own and several present, an unnamed call needs a name", () =>
		Effect.gen(function* () {
			const root = yield* copyMountedSetProject({ own: false });
			const result = yield* loadContext(root, undefined);
			if (!isBundleRefusal(result)) return assert.fail("expected a refusal");
			assert.strictEqual(result.error._tag, "BundleRequired");
			if (result.error._tag === "BundleRequired") assert.deepStrictEqual(result.error.bundles, ["infra", "api"]);
			assert.strictEqual(result.error.remediation.suggestedTool, "list_bundles");
		}).pipe(Effect.provide(ServicesLayer), Effect.scoped),
	);
});

describe("loadOwnContext", () => {
	it.effect("is Some with a bundle of its own and None without", () =>
		Effect.gen(function* () {
			const withOwn = yield* copyMountedSetProject();
			const own = yield* loadOwnContext(withOwn);
			assert.isTrue(Option.isSome(own));
			const without = yield* copyMountedSetProject({ own: false });
			assert.isTrue(Option.isNone(yield* loadOwnContext(without)));
		}).pipe(Effect.provide(ServicesLayer), Effect.scoped),
	);
});

describe("loadContextWithReferences", () => {
	it.effect("loads the whole set once and hands back the chosen bundle's reference context", () =>
		Effect.gen(function* () {
			const root = yield* copyMountedSetProject();
			const ctx = yield* loadContextWithReferences(root, "api");
			if (isBundleRefusal(ctx)) return assert.fail("expected a context");
			assert.strictEqual(ctx.name, "api");
			assert.strictEqual(ctx.loaded.loaded.size, 3);
			assert.strictEqual(ctx.loaded.loaded.get(ctx.bundleRoot)?.bundle, ctx.bundle);
			assert.strictEqual(ctx.references.loaded, ctx.loaded.loaded);
		}).pipe(Effect.provide(ServicesLayer), Effect.scoped),
	);
});
