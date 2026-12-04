import { assert, describe, it } from "@effect/vitest";
import { Git } from "@effected/git";
import { Bundle } from "@okfit/core";
import { Effect, Layer } from "effect";
import { McpServer } from "effect/ai";
import { ConceptRegistry, conceptRegistryLayer } from "../src/index.js";
import { copyFixtureProject } from "./utils/fixtureProject.js";
import { PlatformLayer } from "./utils/harness.js";

/** An `McpServer` that only counts the resources registered with it: the one member the registry calls. */
const recordingServer = (uris: Array<string>) =>
	Layer.succeed(McpServer.McpServer, {
		// Yields before it records, so a second reconcile that is not held back by the lock runs its own check meanwhile.
		addResource: (options: { readonly resource: { readonly uri: string } }) =>
			Effect.yieldNow.pipe(Effect.andThen(Effect.sync(() => void uris.push(options.resource.uri)))),
	} as never);

describe("conceptRegistryLayer", () => {
	it.effect("registers each concept once when two reconciles of the same bundle run together", () =>
		Effect.gen(function* () {
			const root = yield* copyFixtureProject("project");
			const uris: Array<string> = [];
			const bundle = yield* Bundle.load({ root: `${root}/bundle` });
			const registry = yield* ConceptRegistry.pipe(
				Effect.provide(
					conceptRegistryLayer(root).pipe(
						Layer.provide(Layer.mergeAll(recordingServer(uris), Git.layer).pipe(Layer.provideMerge(PlatformLayer))),
					),
				),
			);
			yield* Effect.all([registry.reconcile(bundle), registry.reconcile(bundle)], { concurrency: "unbounded" });
			assert.isAbove(bundle.concepts.size, 0);
			// One registration per concept, not two: without the lock both reconciles see the same unregistered ids.
			assert.strictEqual(uris.length, bundle.concepts.size);
			assert.strictEqual(new Set(uris).size, bundle.concepts.size);
			// A later reconcile of the same bundle registers nothing.
			yield* registry.reconcile(bundle);
			assert.strictEqual(uris.length, bundle.concepts.size);
		}).pipe(Effect.provide(PlatformLayer), Effect.orDie),
	);
});
