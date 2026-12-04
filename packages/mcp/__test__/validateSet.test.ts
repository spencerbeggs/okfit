import { chmod } from "node:fs/promises";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { cliValidateReport } from "./utils/engineReport.js";
import { copyFixtureProject, copyMountedSetProject, listTree } from "./utils/fixtureProject.js";
import { makeHarness } from "./utils/harness.js";

const NodeFs = NodeFileSystem.layer;
const NOW = "2026-10-01T00:00:00Z";

type Structured = Record<string, unknown> & {
	readonly diagnostics?: ReadonlyArray<{ readonly code: string; readonly bundle?: string }>;
	readonly bundles?: ReadonlyArray<{ readonly name: string }>;
	readonly error?: { readonly _tag: string; readonly inputs?: ReadonlyArray<string> };
};

const withoutProducer = (value: Structured) => {
	const { okfit_version: _version, producer: _producer, distribution: _distribution, ...rest } = value;
	return rest;
};

const call = (root: string, args: Record<string, unknown>) =>
	Effect.gen(function* () {
		const harness = yield* makeHarness(root);
		yield* harness.initialize;
		return yield* harness.callTool("validate_bundle", args);
	});

describe("validate_bundle over a bundle set", () => {
	it.effect("one bundle reports what `okfit validate --bundle api --format json` prints, references included", () =>
		Effect.gen(function* () {
			const root = yield* copyMountedSetProject();
			const result = yield* call(root, { bundle: "api", now: NOW });
			assert.notOk(result.isError);
			const got = result.structuredContent as Structured;
			assert.strictEqual(got.producer, "@okfit/mcp");
			// control: without the reference context this lint would be absent
			assert.include(
				(got.diagnostics ?? []).map((d) => d.code),
				"reference-missing",
			);
			assert.deepStrictEqual(withoutProducer(got), yield* cliValidateReport(root, { bundle: "api", now: NOW }));
			assert.deepStrictEqual(
				got.bundles?.map((b) => b.name),
				["api"],
			);
		}).pipe(Effect.scoped),
	);

	it.effect("all: true reports the whole set as the CLI prints it, every finding naming its bundle", () =>
		Effect.gen(function* () {
			const root = yield* copyMountedSetProject();
			const result = yield* call(root, { all: true, now: NOW });
			assert.notOk(result.isError);
			const got = result.structuredContent as Structured;
			assert.deepStrictEqual(withoutProducer(got), yield* cliValidateReport(root, { now: NOW }));
			const named = (got.diagnostics ?? []).filter((d) => d.bundle !== undefined);
			assert.isAbove(named.length, 0);
			assert.isAbove((got.bundles ?? []).length, 1);
			// the broken bundle's own config finding is reported against it
			assert.isTrue((got.diagnostics ?? []).some((d) => d.bundle === "broken"));
		}).pipe(Effect.scoped),
	);

	it.effect("all with bundle, or all with documents, is ConflictingInputs on the success channel", () =>
		Effect.gen(function* () {
			const root = yield* copyMountedSetProject();
			const withBundle = yield* call(root, { all: true, bundle: "api" });
			assert.notOk(withBundle.isError);
			const a = withBundle.structuredContent as Structured;
			assert.strictEqual(a.ok, false);
			assert.strictEqual(a.error?._tag, "ConflictingInputs");
			assert.deepStrictEqual(a.error?.inputs, ["all", "bundle"]);
			const withDocs = yield* call(root, { all: true, documents: [{ path: "decisions/new.md", text: "x" }] });
			assert.notOk(withDocs.isError);
			const b = withDocs.structuredContent as Structured;
			assert.strictEqual(b.error?._tag, "ConflictingInputs");
			assert.deepStrictEqual(b.error?.inputs, ["all", "documents"]);
		}).pipe(Effect.scoped),
	);

	it.effect("documents stand in for disk in a read-only bundle and nothing is written to it", () =>
		Effect.gen(function* () {
			const root = yield* copyMountedSetProject();
			const infra = `${root}/mounts/knowledge/infra`;
			const before = yield* listTree(infra);
			const text = "---\ntype: Decision\ntitle: New\ndescription: A new one.\nstatus: stable\n---\n\n# New\n\nBody.\n";
			const result = yield* call(root, { bundle: "infra", now: NOW, documents: [{ path: "decisions/new.md", text }] });
			assert.notOk(result.isError);
			const got = result.structuredContent as Structured;
			assert.strictEqual(got.bundles?.[0]?.name, "infra");
			assert.strictEqual(got.summary !== undefined && (got.summary as { concepts: number }).concepts, 3);
			assert.deepStrictEqual(yield* listTree(infra), before);
			const fs = yield* FileSystem.FileSystem;
			assert.isFalse(yield* fs.exists(`${infra}/decisions/new.md`));
		}).pipe(Effect.provide(NodeFs), Effect.scoped),
	);

	it.effect("a project with one bundle answers as before, plus a one-entry bundles array", () =>
		Effect.gen(function* () {
			const root = yield* copyFixtureProject("project");
			const result = yield* call(root, { now: NOW });
			assert.notOk(result.isError);
			const got = result.structuredContent as Structured;
			assert.strictEqual(got.bundles?.length, 1);
			assert.deepStrictEqual(
				withoutProducer(got),
				yield* cliValidateReport(root, { bundle: got.bundles?.[0]?.name ?? "", now: NOW }),
			);
		}).pipe(Effect.scoped),
	);

	it.effect("a bundle that fails to load under all is a refused call naming it", () =>
		Effect.gen(function* () {
			const root = yield* copyMountedSetProject();
			// A concept the loader cannot read fails the bundle's load.
			const locked = `${root}/mounts/notes/api/endpoints/orders.md`;
			yield* Effect.promise(() => chmod(locked, 0));
			yield* Effect.addFinalizer(() => Effect.promise(() => chmod(locked, 0o755)));
			const result = yield* call(root, { all: true, now: NOW });
			assert.isTrue(result.isError);
			assert.include(result.content[0]?.text ?? "", 'bundle "api"');
		}).pipe(Effect.scoped),
	);

	it.effect("a set whose only bundle is not mounted reports the CLI's set envelope, not a refusal", () =>
		Effect.gen(function* () {
			const root = yield* copyMountedSetProject({ own: false });
			const fs = yield* FileSystem.FileSystem;
			yield* fs.remove(`${root}/mounts`, { recursive: true });
			const result = yield* call(root, { all: true, now: NOW });
			assert.notOk(result.isError);
			const got = result.structuredContent as Structured;
			assert.notStrictEqual(got.ok, false);
			assert.deepStrictEqual(withoutProducer(got), yield* cliValidateReport(root, { now: NOW }));
			assert.isTrue((got.bundles ?? []).every((b) => (b as { state?: string }).state !== "present"));
		}).pipe(Effect.provide(NodeFs), Effect.scoped),
	);

	it.effect("an unknown bundle, or none named where several are present, is data on the success channel", () =>
		Effect.gen(function* () {
			const root = yield* copyMountedSetProject({ own: false });
			const unknown = yield* call(root, { bundle: "nope" });
			assert.notOk(unknown.isError);
			assert.strictEqual((unknown.structuredContent as Structured).error?._tag, "UnknownBundle");
			const none = yield* call(root, {});
			assert.notOk(none.isError);
			assert.strictEqual((none.structuredContent as Structured).error?._tag, "BundleRequired");
		}).pipe(Effect.scoped),
	);
});
