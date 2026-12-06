import { existsSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { SourceBoundary } from "@effected/workspaces/testing";
import { Effect } from "effect";

const PACKAGES = resolve(import.meta.dirname, "..", "..");
const WORKSPACE = resolve(PACKAGES, "..");

/** `effect/reactivity` is the fact graph's own business: no other `src/` in the workspace may import it. */
const REACTIVITY_RULE = { forbidImports: ["effect/reactivity"] };

/** The two files of the fact graph that may import it, relative to the engine's `src`. */
const WAIVED = ["facts/FactGraph.ts", "facts/snapshot.ts"];

/** The `src` root of every workspace package that ships one: each `packages/*` and the agent plugin's own `plugin/`. */
const srcRoots = (): ReadonlyArray<string> =>
	[
		...readdirSync(PACKAGES, { withFileTypes: true })
			.filter((e) => e.isDirectory())
			.map((e) => join(PACKAGES, e.name)),
		join(WORKSPACE, "plugin"),
	]
		.map((dir) => join(dir, "src"))
		.filter((dir) => existsSync(dir));

describe("effect/reactivity is confined to the fact graph", () => {
	it.effect("no src/ in the workspace imports effect/reactivity, except the two fact graph files", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(SourceBoundary.verifyFixtures(), []);
			const roots = srcRoots();
			const engineRoot = join(PACKAGES, "engine", "src");
			// Non-vacuity: the engine's `src` must be among the roots, or the waiver below could match nothing and
			// every other package could be skipped without a failure.
			assert.isTrue(roots.includes(engineRoot), "expected packages/engine/src among the scanned roots");
			assert.isAtLeast(roots.length, 6);
			const scans = yield* Effect.forEach(roots, (root) =>
				SourceBoundary.scan({
					root,
					rules: [REACTIVITY_RULE],
					allowRules: { forbidImports: WAIVED },
				}).pipe(Effect.map((scan) => ({ root, scan }))),
			);
			assert.isAbove(
				scans.reduce((total, { scan }) => total + scan.files.length, 0),
				0,
			);
			// Joined, so a failure prints the offending files instead of an elided array.
			assert.strictEqual(
				scans
					.flatMap(({ root, scan }) => scan.violations.map((violation) => `${relative(WORKSPACE, root)}/${violation}`))
					.join("\n"),
				"",
			);
			// The confinement matched: a rule or a waiver that finds nothing would pass the check above for free.
			const engine = scans.find(({ root }) => root === engineRoot);
			const waivedFiles = new Set((engine?.scan.waived ?? []).map((offence) => offence.file));
			for (const file of WAIVED) {
				assert.isTrue(waivedFiles.has(file), `expected ${file} to be waived, waived: ${[...waivedFiles].join(", ")}`);
			}
		}).pipe(Effect.provide(NodeServices.layer)),
	);

	// Positive controls over the raw scanner, no filesystem: the rule flags every import form of the module and
	// spares the rest of `effect`, so the scan above is not clean because the rule cannot see.
	it("SourceBoundary.check flags each import form of effect/reactivity and spares effect", () => {
		const flagged = (source: string): number => SourceBoundary.check("x.ts", source, [REACTIVITY_RULE]).length;
		assert.isAbove(flagged('import { Atom } from "effect/reactivity";'), 0);
		assert.isAbove(flagged('import type { AtomRegistry } from "effect/reactivity";'), 0);
		assert.isAbove(flagged('import "effect/reactivity";'), 0);
		assert.isAbove(flagged('export { Atom } from "effect/reactivity";'), 0);
		assert.isAbove(flagged('import { Atom } from "effect/reactivity/Atom";'), 0);
		assert.strictEqual(flagged('import { Effect } from "effect";'), 0);
		assert.strictEqual(flagged('import { Graph } from "effect/Graph";'), 0);
	});
});
