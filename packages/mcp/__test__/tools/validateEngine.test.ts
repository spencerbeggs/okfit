import { appendFileSync } from "node:fs";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { cliValidateReport } from "../utils/engineReport.js";
import { copyFixtureProject, copyMountedSetProject } from "../utils/fixtureProject.js";
import { makeHarness } from "../utils/harness.js";

// `validate_bundle` and the two resources read through the engine (`resolveFolderSet`, `openDocuments`, `runEntries`, one
// engine per call). The CLI report here is the envelope `collectSet` and `setEnvelope` build from the reference `runSet`
// path over the same tree (`cliValidateReport`), which every other command still calls: `@okfit/mcp` does not depend on
// `@okfit/cli`, and the engine's own parity test cannot import this package.

const NOW = "2026-10-01T00:00:00Z";

type Structured = Record<string, unknown> & {
	readonly diagnostics?: ReadonlyArray<{ readonly code: string; readonly bundle?: string }>;
};

const withoutProducer = (value: Structured) => {
	const { okfit_version: _version, producer: _producer, distribution: _distribution, ...rest } = value;
	return rest;
};

describe("validate_bundle through the engine", () => {
	it.effect("validate_bundle equals the CLI report for the same tree", () =>
		Effect.gen(function* () {
			const root = yield* copyMountedSetProject();
			const harness = yield* makeHarness(root);
			yield* harness.initialize;

			const whole = yield* harness.callTool("validate_bundle", { all: true, now: NOW });
			assert.notOk(whole.isError);
			const all = whole.structuredContent as Structured;
			// Controls: the set holds several bundles and a cross-bundle finding, so equality is not over an empty report.
			assert.isAbove(Object.keys(all).length, 0);
			assert.include(
				(all.diagnostics ?? []).map((one) => one.code),
				"reference-missing",
			);
			assert.isAbove(new Set((all.diagnostics ?? []).map((one) => one.bundle)).size, 1);
			assert.deepStrictEqual(withoutProducer(all), yield* cliValidateReport(root, { now: NOW }));

			const one = yield* harness.callTool("validate_bundle", { bundle: "api", now: NOW });
			assert.notOk(one.isError);
			assert.deepStrictEqual(
				withoutProducer(one.structuredContent as Structured),
				yield* cliValidateReport(root, { bundle: "api", now: NOW }),
			);
		}).pipe(Effect.scoped),
	);

	it.effect("a malformed config refuses with today's text", () =>
		Effect.gen(function* () {
			const root = yield* copyFixtureProject("broken-config");
			const harness = yield* makeHarness(root);
			yield* harness.initialize;
			const result = yield* harness.callTool("validate_bundle", { now: NOW });
			assert.isTrue(result.isError);
			assert.strictEqual(result.content.length, 1);
			// Captured from the handler before it read through the engine, over this fixture, with its directory as `<root>`.
			assert.strictEqual(
				(result.content[0]?.text ?? "").replaceAll(root, "<root>"),
				"malformed config <root>/.config/okfit.toml: toml parse failed: UnterminatedString at 2:8. Check the project's .okfit.toml, okfit.toml, or .config/okfit.toml for a syntax or schema error; remove it to fall back to defaults. Try describe_vocabulary.",
			);
		}).pipe(Effect.scoped),
	);

	it.effect("a resource read after the bundle changed on disk serves the new text", () =>
		Effect.gen(function* () {
			const root = yield* copyFixtureProject("project");
			const harness = yield* makeHarness(root);
			yield* harness.initialize;
			const uri = "okf://concept/metrics/revenue";
			const before = yield* harness.readResource(uri);
			const marker = "A LINE ADDED AFTER THE FIRST READ";
			// Control: the marker is not in the first read, so finding it in the second proves a re-read.
			assert.notInclude(before.contents[0]?.text ?? "", marker);
			yield* Effect.sync(() => appendFileSync(`${root}/bundle/metrics/revenue.md`, `\n${marker}\n`));
			const after = yield* harness.readResource(uri);
			assert.include(after.contents[0]?.text ?? "", marker);
		}).pipe(Effect.scoped),
	);
});
