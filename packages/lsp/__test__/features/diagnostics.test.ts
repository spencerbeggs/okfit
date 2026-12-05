import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeDiagnosticsFeature } from "../../src/features/diagnostics.js";
import { makeFakeRegistry } from "../utils/fakeRegistry.js";
import type { Published, ServeHarness } from "../utils/harness.js";
import { makeServeHarness } from "../utils/harness.js";
import { testPlatform } from "../utils/platform.js";

const ROOT = "/bundle";
const FILE = "/bundle/modules/alpha.md";

describe("makeDiagnosticsFeature: document events", () => {
	it.effect("open and save schedule full, change and close schedule edit, each after its overlay update", () =>
		Effect.gen(function* () {
			const { registry, calls } = makeFakeRegistry(ROOT);
			const feature = yield* makeDiagnosticsFeature(registry);
			yield* feature.onDocumentEvent({ kind: "open", path: FILE, text: "a", version: 1 });
			yield* feature.onDocumentEvent({ kind: "change", path: FILE, text: "b", version: 2 });
			yield* feature.onDocumentEvent({ kind: "save", path: FILE });
			yield* feature.onDocumentEvent({ kind: "close", path: FILE });
			assert.deepStrictEqual(calls, [
				{ op: "open", path: FILE, text: "a", version: 1 },
				{ op: "schedule", tier: "full" },
				{ op: "change", path: FILE, text: "b", version: 2 },
				{ op: "schedule", tier: "edit" },
				{ op: "schedule", tier: "full" },
				{ op: "close", path: FILE },
				{ op: "schedule", tier: "edit" },
			]);
		}).pipe(Effect.provide(testPlatform())),
	);

	it.effect("a document outside every bundle root touches neither session nor scheduler", () =>
		Effect.gen(function* () {
			const { registry, calls } = makeFakeRegistry(ROOT);
			const feature = yield* makeDiagnosticsFeature(registry);
			yield* feature.onDocumentEvent({ kind: "open", path: "/elsewhere/README.md", text: "a", version: 1 });
			yield* feature.onDocumentEvent({ kind: "save", path: "/elsewhere/README.md" });
			assert.deepStrictEqual(calls, []);
		}).pipe(Effect.provide(testPlatform())),
	);
});

describe("the OKF 0.3 migration report in the editor (#489)", () => {
	const INDEX = "okf/index.md";
	const ALPHA = "okf/modules/alpha.md";
	const GAMMA = "okf/modules/gamma.md";

	/** The fixture declares 0.2; `project.md` sits at the bundle root, so a bare link to it from `alpha.md` resolves only from the root. */
	const seed = (h: ServeHarness, indexText?: string) =>
		Effect.promise(async () => {
			// a concept that is never opened, with its own root-only link
			await writeFile(
				join(h.root, GAMMA),
				"---\ntype: Module\ntitle: Gamma\ndescription: Never opened.\n---\n\n# Gamma\n\nSee [Project](project.md).\n",
				"utf8",
			);
			const alpha = join(h.root, ALPHA);
			await writeFile(alpha, `${await readFile(alpha, "utf8")}\nSee [Project](project.md).\n`, "utf8");
			if (indexText !== undefined) await writeFile(join(h.root, INDEX), indexText, "utf8");
		});

	const migrate = (published: Published) =>
		published.diagnostics.filter((entry) => (entry.data as { source?: string } | undefined)?.source === "migrate");

	/** The next publish for `relative` that satisfies `ok`. */
	const publishWhere = (h: ServeHarness, relative: string, ok: (published: Published) => boolean) =>
		h.drainUntil((published) => published.uri === h.uriOf(relative) && ok(published)).pipe(Effect.orDie);

	const indexText = (version: string) =>
		`---\nokf_version: "${version}"\n---\n\n# LSP Fixture\n\n- [Modules](modules/index.md)\n`;

	it.live("an older bundle publishes the migration report without being asked (#489)", () =>
		Effect.gen(function* () {
			const h = yield* makeServeHarness({ okfVersion: "0.2" });
			yield* seed(h);
			yield* h.initialize;
			yield* h.open(INDEX);
			yield* h.open(ALPHA);
			const index = yield* publishWhere(h, INDEX, (p) => migrate(p).length > 0);
			const version = index.diagnostics.find((entry) => entry.code === "okf-version-older");
			assert.deepStrictEqual(version?.data, { source: "migrate", fix: "okf-version" });
			const alpha = yield* publishWhere(h, ALPHA, (p) => migrate(p).length > 0);
			const path = alpha.diagnostics.find((entry) => entry.code === "root-relative-path");
			assert.deepStrictEqual(path?.data, { source: "migrate", fix: "root-relative-path" });
		}).pipe(Effect.scoped),
	);

	it.live("a current bundle publishes no migration report", () =>
		Effect.gen(function* () {
			const h = yield* makeServeHarness();
			yield* seed(h, indexText("0.3"));
			yield* h.initialize;
			yield* h.open(INDEX);
			yield* h.open(ALPHA);
			// a lint publish for the concept proves the revalidate ran (its bare link is broken under 0.3); it carries no migrate entry.
			const alpha = yield* publishWhere(h, ALPHA, (p) => p.diagnostics.length > 0);
			assert.deepStrictEqual(migrate(alpha), []);
			assert.isTrue(alpha.diagnostics.some((entry) => entry.code === "broken-links"));
		}).pipe(Effect.scoped),
	);

	it.live("declaring 0.3 in the open index.md clears the report from every file, and 0.2 restores it", () =>
		Effect.gen(function* () {
			const h = yield* makeServeHarness({ okfVersion: "0.2" });
			yield* seed(h);
			yield* h.initialize;
			yield* h.open(INDEX);
			yield* h.open(ALPHA);
			yield* publishWhere(h, ALPHA, (p) => migrate(p).length > 0);
			yield* publishWhere(h, GAMMA, (p) => migrate(p).length > 0);
			yield* h.change(INDEX, indexText("0.3"), 2);
			yield* publishWhere(h, ALPHA, (p) => migrate(p).length === 0);
			yield* publishWhere(h, GAMMA, (p) => migrate(p).length === 0);
			yield* publishWhere(h, INDEX, (p) => migrate(p).length === 0);
			yield* h.change(INDEX, indexText("0.2"), 3);
			yield* publishWhere(h, INDEX, (p) => migrate(p).length > 0);
			yield* publishWhere(h, ALPHA, (p) => migrate(p).length > 0);
			yield* publishWhere(h, GAMMA, (p) => migrate(p).length > 0);
		}).pipe(Effect.scoped),
	);

	it.live("a migrate diagnostic on line 0 of a BOM buffer maps to editor coordinates", () =>
		Effect.gen(function* () {
			const h = yield* makeServeHarness({ okfVersion: "0.2" });
			// no okf_version: `okf-version-undeclared` has no range, so it falls back to the frontmatter block at line 0.
			const undeclared = "---\ndescription: Fixture\n---\n\n# LSP Fixture\n\n- [Modules](modules/index.md)\n";
			yield* seed(h, undeclared);
			yield* h.initialize;
			yield* h.open(INDEX);
			const undeclaredAt = (p: Published) =>
				p.diagnostics.find((entry) => entry.code === "okf-version-undeclared")?.range;
			const plain = yield* publishWhere(h, INDEX, (p) => undeclaredAt(p) !== undefined);
			assert.deepStrictEqual(undeclaredAt(plain)?.start, { line: 0, character: 0 });
			yield* h.change(INDEX, `\uFEFF${undeclared}`, 2);
			const bom = yield* publishWhere(h, INDEX, (p) => undeclaredAt(p)?.start.character === 1);
			assert.deepStrictEqual(undeclaredAt(bom)?.start, { line: 0, character: 1 });
			// a zero-width range at line 0 moves as a whole.
			assert.deepStrictEqual(undeclaredAt(bom)?.end, { line: 0, character: 1 });
		}).pipe(Effect.scoped),
	);
});
