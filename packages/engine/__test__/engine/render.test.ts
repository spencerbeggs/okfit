import { assert, describe, it } from "@effect/vitest";
import type { LoadedBundle } from "@okfit/core";
import { Bundle, Diagnostic, DiagnosticRange } from "@okfit/core";
import { Effect } from "effect";
import type { StepResult } from "../../src/engine/bundleStep.js";
import { renderDiagnostics } from "../../src/engine/render.js";
import type { MigrationFinding } from "../../src/migrate/findings.js";
import { collect, sort } from "../../src/render/sort.js";
import { withFallbackRange } from "../../src/session/range.js";
import type { RunResult } from "../../src/validate/run.js";
import { ROOT, SEED } from "../utils/bundle.js";
import { enginePlatform } from "../utils/engine.js";

const range = (offset: number) => DiagnosticRange.make({ offset, length: 1, line: 0, character: offset });

const conformance = [
	Diagnostic.make({ file: "b.md", code: "frontmatter-unclosed", severity: "error", message: "unclosed" }),
];
const lint = [
	// Range-less: the fallback points it at the frontmatter block.
	Diagnostic.make({ file: "a.md", code: "status-missing", severity: "warning", message: "no status" }),
	Diagnostic.make({ file: "a.md", code: "broken-links", severity: "error", message: "late", range: range(40) }),
	Diagnostic.make({ file: "a.md", code: "broken-links", severity: "error", message: "early", range: range(2) }),
	// Bundle-level: never given a range.
	Diagnostic.make({ file: "", code: "missing-index", severity: "info", message: "no index" }),
];
const profile = [
	{ file: "", code: "project-missing", severity: "error", message: "no project" },
] as const satisfies RunResult["profileDiagnostics"];
const sessionMigration: ReadonlyArray<MigrationFinding> = [
	{ file: "index.md", code: "okf-version-undeclared", severity: "info", message: "undeclared", fix: "okf-version" },
];
const runMigration: ReadonlyArray<MigrationFinding> = [
	{ file: "a.md", code: "root-relative-path", severity: "warning", message: "rooted", fix: "root-relative-path" },
];

const resultFor = (bundle: LoadedBundle, migration: ReadonlyArray<MigrationFinding>): RunResult => ({
	bundle,
	report: { conformance, lint },
	profileDiagnostics: profile,
	signals: new Map(),
	migration,
	legacyKeys: [],
});

describe("rendered", () => {
	it.effect("equals the session's list", () =>
		Effect.gen(function* () {
			const bundle = yield* Bundle.load({ root: ROOT });
			const step: StepResult = { run: resultFor(bundle, []), migration: sessionMigration };
			// What the session writes out: sort(collect(...).map(fallback)), the step's own migration list.
			const expected = sort(
				collect(conformance, lint, profile, sessionMigration).map((diagnostic) =>
					withFallbackRange(bundle, diagnostic),
				),
			);
			const rendered = renderDiagnostics(step);
			assert.deepStrictEqual(rendered, expected);
			// Non-vacuity: one finding of each source, and the fallback moved the range-less one.
			assert.deepStrictEqual([...new Set(rendered.map((diagnostic) => diagnostic.source))].sort(), [
				"core.conformance",
				"core.lint",
				"migrate",
				"profile",
			]);
			const missing = rendered.find((diagnostic) => diagnostic.code === "status-missing");
			assert.isDefined(missing?.range);
			assert.deepStrictEqual(
				rendered.filter((d) => d.file === "a.md" && d.code === "broken-links").map((d) => d.message),
				["early", "late"],
			);
		}).pipe(Effect.provide(enginePlatform(SEED))),
	);

	it.effect("takes the run's migration list when the step's is empty, and the step's when it is not", () =>
		Effect.gen(function* () {
			const bundle = yield* Bundle.load({ root: ROOT });
			const migrate = (step: StepResult) =>
				renderDiagnostics(step)
					.filter((diagnostic) => diagnostic.source === "migrate")
					.map((diagnostic) => diagnostic.code);
			assert.deepStrictEqual(migrate({ run: resultFor(bundle, runMigration), migration: [] }), ["root-relative-path"]);
			assert.deepStrictEqual(migrate({ run: resultFor(bundle, runMigration), migration: sessionMigration }), [
				"okf-version-undeclared",
			]);
			assert.deepStrictEqual(migrate({ run: resultFor(bundle, []), migration: [] }), []);
		}).pipe(Effect.provide(enginePlatform(SEED))),
	);
});
