import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { copyMountedSetProject } from "./utils/fixtureProject.js";
import { makeHarness } from "./utils/harness.js";

const open = (options?: { readonly own?: boolean }) =>
	Effect.gen(function* () {
		const root = yield* copyMountedSetProject(options);
		const harness = yield* makeHarness(root);
		yield* harness.initialize;
		return { root, harness };
	});

const structured = (result: { readonly structuredContent?: unknown }) =>
	result.structuredContent as Record<string, unknown> & { readonly error?: Record<string, unknown> };

describe("the bundle input of the four plain read tools", () => {
	it.effect("get_concept reads the named bundle's concept and names the bundle", () =>
		Effect.gen(function* () {
			const { harness } = yield* open();
			const infra = structured(yield* harness.callTool("get_concept", { bundle: "infra", id: "decisions/shared" }));
			const api = structured(yield* harness.callTool("get_concept", { bundle: "api", id: "decisions/shared" }));
			assert.strictEqual(infra.bundle, "infra");
			assert.strictEqual(api.bundle, "api");
			assert.include(String(infra.raw), "managed database");
			assert.include(String(api.raw), "hosted queue");
			assert.notStrictEqual(infra.raw, api.raw);
		}).pipe(Effect.scoped),
	);

	it.effect("list_concepts lists only the named bundle's ids", () =>
		Effect.gen(function* () {
			const { harness } = yield* open();
			const listed = structured(yield* harness.callTool("list_concepts", { bundle: "api" }));
			assert.strictEqual(listed.bundle, "api");
			const ids = (listed.items as ReadonlyArray<{ readonly id: string }>).map((item) => item.id).toSorted();
			assert.deepStrictEqual(ids, ["decisions/shared", "endpoints/orders"]);
		}).pipe(Effect.scoped),
	);

	it.effect("describe_vocabulary reports the named bundle's root", () =>
		Effect.gen(function* () {
			const { harness } = yield* open();
			const described = structured(yield* harness.callTool("describe_vocabulary", { bundle: "infra" }));
			assert.strictEqual(described.bundle, "infra");
			assert.isTrue(String(described.bundle_root).endsWith("knowledge/infra"));
		}).pipe(Effect.scoped),
	);

	it.effect("a call that omits bundle is the own bundle, named in the answer", () =>
		Effect.gen(function* () {
			const { harness } = yield* open();
			for (const tool of ["describe_vocabulary", "list_concepts", "stale_report"]) {
				const result = yield* harness.callTool(tool, {});
				assert.notOk(result.isError, tool);
				assert.strictEqual(structured(result).bundle, "okf", tool);
			}
		}).pipe(Effect.scoped),
	);

	it.effect("a bundle that is not mounted is an envelope on the success channel, never isError", () =>
		Effect.gen(function* () {
			const { harness } = yield* open();
			for (const tool of ["stale_report", "list_concepts", "describe_vocabulary"]) {
				const result = yield* harness.callTool(tool, { bundle: "ghost" });
				assert.notOk(result.isError, tool);
				const out = structured(result);
				assert.strictEqual(out.ok, false, tool);
				assert.strictEqual(out.error?._tag, "BundleNotMounted", tool);
			}
			const concept = yield* harness.callTool("get_concept", { bundle: "ghost", id: "decisions/shared" });
			assert.notOk(concept.isError);
			assert.strictEqual(structured(concept).error?._tag, "BundleNotMounted");
		}).pipe(Effect.scoped),
	);

	it.effect("without a bundle of its own, a call that names none is refused as data naming the choices", () =>
		Effect.gen(function* () {
			const { harness } = yield* open({ own: false });
			const result = yield* harness.callTool("list_concepts", {});
			assert.notOk(result.isError);
			const out = structured(result);
			assert.strictEqual(out.error?._tag, "BundleRequired");
			assert.deepStrictEqual(out.error?.bundles, ["infra", "api"]);
			const named = structured(yield* harness.callTool("list_concepts", { bundle: "infra" }));
			assert.strictEqual(named.bundle, "infra");
		}).pipe(Effect.scoped),
	);

	it.effect("resolves the set on every call: a bundle dropped from the config is unknown on the same server", () =>
		Effect.gen(function* () {
			const { root, harness } = yield* open();
			const before = structured(yield* harness.callTool("get_concept", { bundle: "api", id: "decisions/shared" }));
			assert.strictEqual(before.ok, true);
			const fs = yield* Effect.service(FileSystem.FileSystem);
			const config = `${root}/.config/okfit.toml`;
			const text = yield* fs.readFileString(config);
			yield* fs.writeFileString(config, text.replace('bundles = ["api", "broken"]', 'bundles = ["broken"]'));
			const after = structured(yield* harness.callTool("get_concept", { bundle: "api", id: "decisions/shared" }));
			assert.strictEqual(after.ok, false);
			assert.strictEqual(after.error?._tag, "UnknownBundle");
		}).pipe(Effect.provide(NodeFileSystem.layer), Effect.scoped),
	);

	it.effect("a broken bundle in the set does not stop a call on another bundle", () =>
		Effect.gen(function* () {
			const { harness } = yield* open();
			const result = yield* harness.callTool("get_concept", { bundle: "infra", id: "decisions/shared" });
			assert.notOk(result.isError);
			assert.strictEqual(structured(result).ok, true);
		}).pipe(Effect.scoped),
	);

	it.effect("rejects an unknown input key", () =>
		Effect.gen(function* () {
			const { harness } = yield* open();
			const result = yield* harness.callTool("get_concept", { bundle: "infra", id: "decisions/shared", extra: 1 });
			assert.isTrue(result.isError);
			assert.include(result.content[0]?.text ?? "", "extra");
		}).pipe(Effect.scoped),
	);
});
