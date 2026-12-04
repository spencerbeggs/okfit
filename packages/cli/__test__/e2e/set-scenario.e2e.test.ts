/**
 * @module-tag e2e
 */

// The end-to-end scenario of multi-bundle slice 1: a project with its own `[bundle]`, a checkout whose root config
// discovers two bundles, and a local file adding a third. Spawns the built bin; each run builds its own temp copy.

import { rm } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeSandbox, writeSeedInto } from "./utils/fixtures.js";
import { runOkfit } from "./utils/okfit.js";
import { TestPlatform } from "./utils/platform.js";
import { note, setProject, withoutSetKeys } from "./utils/set.js";

interface Report {
	readonly exit_code: number;
	readonly bundles: ReadonlyArray<{ readonly name: string; readonly state: string; readonly concepts: number }>;
	readonly diagnostics: ReadonlyArray<{
		readonly code: string;
		readonly severity: string;
		readonly file: string;
		readonly message: string;
		readonly bundle?: string;
	}>;
}

/** The scenario, with a warning in kit's own content (a broken link) so "the same findings" has something to compare. */
const seed = { ...setProject(), "bundles/shared/kit/x.md": note("", "See [nothing](./missing.md).\n") };

const scenario = Effect.gen(function* () {
	const sandbox = yield* Effect.promise(() => makeSandbox());
	yield* Effect.promise(() => writeSeedInto(sandbox.cwd, seed));
	return sandbox;
}).pipe(Effect.provide(TestPlatform));

const validateJson = (cwd: string, env: Record<string, string>, args: ReadonlyArray<string> = []) =>
	Effect.gen(function* () {
		const result = yield* runOkfit(["validate", "--format", "json", ...args], { cwd, env });
		return { result, report: JSON.parse(result.stdout) as Report };
	}).pipe(Effect.provide(TestPlatform));

describe("the bundle set, end to end", () => {
	it.effect("validates the own bundle, both checkout bundles and the local one, and a kit: reference resolves", () =>
		Effect.gen(function* () {
			const sandbox = yield* scenario;
			const { result, report } = yield* validateJson(sandbox.cwd, sandbox.env);
			assert.strictEqual(result.exitCode, 0, result.stderr);
			assert.deepStrictEqual(
				report.bundles.map((b) => [b.name, b.state, b.concepts]),
				[
					["okf", "present", 1],
					["private", "present", 1],
					["kit", "present", 1],
					["patterns", "present", 1],
				],
			);
			// the reference from okf/idea.md into kit resolved: nothing about it, in any bundle
			assert.deepStrictEqual(
				report.diagnostics.filter((d) => d.code.startsWith("reference-")),
				[],
			);
			// control: the same reference to a root nobody declared is reported, so the empty list above means "resolved"
			const other = yield* Effect.promise(() => makeSandbox());
			yield* Effect.promise(() => writeSeedInto(other.cwd, { ...seed, "okf/idea.md": note("resource: zz:x.md\n") }));
			const bad = yield* validateJson(other.cwd, other.env);
			assert.include(
				bad.report.diagnostics.map((d) => d.code),
				"reference-undeclared",
			);
		}),
	);

	it.effect("deleting the checkout turns the reference into one reference-not-mounted info and exit 0", () =>
		Effect.gen(function* () {
			const sandbox = yield* scenario;
			yield* Effect.promise(() => rm(join(sandbox.cwd, "bundles", "shared"), { recursive: true }));
			const { result, report } = yield* validateJson(sandbox.cwd, sandbox.env);
			assert.strictEqual(result.exitCode, 0, result.stderr);
			const notMounted = report.diagnostics.filter((d) => d.code === "reference-not-mounted");
			assert.strictEqual(notMounted.length, 1);
			assert.strictEqual(notMounted[0]?.severity, "info");
			assert.strictEqual(notMounted[0]?.bundle, "okf");
			assert.strictEqual(notMounted[0]?.file, "idea.md");
			assert.deepStrictEqual(
				report.bundles.map((b) => b.name),
				["okf", "private"],
			);
		}),
	);

	it.effect("from inside shared/kit the bundle validates alone, with the same findings for its own content", () =>
		Effect.gen(function* () {
			const sandbox = yield* scenario;
			const inSet = yield* validateJson(sandbox.cwd, sandbox.env, ["--bundle", "kit"]);
			const kitDir = join(sandbox.cwd, "bundles", "shared", "kit");
			const alone = yield* validateJson(kitDir, sandbox.env);
			assert.deepStrictEqual(
				alone.report.bundles.map((b) => b.name),
				["kit"],
			);
			const own = inSet.report.diagnostics.filter((d) => d.bundle === "kit");
			assert.isAbove(own.length, 0, "the scenario has a finding to compare");
			assert.deepStrictEqual(withoutSetKeys(alone.report.diagnostics), withoutSetKeys(own));
			assert.strictEqual(alone.result.exitCode, inSet.result.exitCode);
		}),
	);

	it.effect("at the checkout's root both of its bundles validate, and no bundle of its own is loaded", () =>
		Effect.gen(function* () {
			const sandbox = yield* scenario;
			const root = join(sandbox.cwd, "bundles", "shared");
			const { result, report } = yield* validateJson(root, sandbox.env);
			assert.strictEqual(result.exitCode, 0, result.stderr);
			assert.deepStrictEqual(
				report.bundles.map((b) => b.name),
				["kit", "patterns"],
			);
		}),
	);
});
