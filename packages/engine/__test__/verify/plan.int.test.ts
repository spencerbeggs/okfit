/**
 * @module-tag int
 */

// planVerifySet reads each bundle's identity from its own repository under that bundle's git trust, and turns a
// hostile repository into a clean refusal. The trust each read runs under is witnessed in plan.test.ts. Real git in temp directories, under the kit's `GitFixture` environment.

import { assert, layer } from "@effect/vitest";
import { GitFixture } from "@effected/git/testing";
import { DateTime, Effect, FileSystem, Option, Path } from "effect";
import { planVerifySet } from "../../src/verify/plan.js";
import { entryOf, setOf } from "../utils/entry.js";
import { GitFixtureLayer } from "../utils/spawns.js";

const CONCEPT = "---\ntype: Module\ntitle: A\n---\n\n# A\n";
const NOW = DateTime.makeUnsafe("2026-12-01T00:00:00Z");

const ADA: ReadonlyArray<readonly [string, string]> = [
	["user.name", "Ada"],
	["user.email", "ada@example.com"],
];

/** A committed repository holding one concept, with `keys` in its own local config; the repository is the bundle. */
const repoWith = (keys: ReadonlyArray<readonly [string, string]>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const repo = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "okfit-plan-" }));
		yield* fs.writeFileString(path.join(repo, "a.md"), CONCEPT);
		yield* GitFixture.git(repo, ["init", "-q", "-b", "main"]);
		yield* GitFixture.git(repo, ["add", "-A"]);
		yield* GitFixture.git(repo, ["commit", "-q", "-m", "seed"]);
		for (const [key, value] of keys) yield* GitFixture.git(repo, ["config", "--local", key, value]);
		return repo;
	});

/** One bundle's plan with `candidates: "none"`, which resolves only the identity. */
const planOf = (repo: string, checkout: Option.Option<string>) => {
	const entry = entryOf(repo, "read-write", { name: "kb", checkout });
	return planVerifySet({
		set: setOf([entry]),
		entries: [entry],
		candidates: "none",
		dryRun: false,
		now: NOW,
	}).pipe(Effect.map((plan) => plan.bundles[0]));
};

layer(GitFixtureLayer)("planVerifySet under each bundle's own git trust", (it) => {
	it.effect("a hostile okfit.actor is Refused no-identity with one clean line", () =>
		Effect.gen(function* () {
			const hostile = "human:ada\u001b[31m‮evil\nsecond line";
			const repo = yield* repoWith([...ADA, ["okfit.actor", hostile]]);
			const plan = yield* planOf(repo, Option.none());
			assert.strictEqual(plan?._tag, "Refused");
			if (plan?._tag !== "Refused") return;
			assert.strictEqual(plan.reason, "no-identity");
			assert.strictEqual(plan.exitCode, 3);
			assert.notMatch(plan.message, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
			assert.include(plan.message, "evil");
		}),
	);

	it.effect("a megabyte-long okfit.actor is cut in the message", () =>
		Effect.gen(function* () {
			const repo = yield* repoWith([...ADA, ["okfit.actor", `human:${"a".repeat(100_000)}@`]]);
			const plan = yield* planOf(repo, Option.none());
			assert.strictEqual(plan?._tag, "Refused");
			if (plan?._tag !== "Refused") return;
			assert.strictEqual(plan.reason, "no-identity");
			assert.isAtMost(plan.message.length, 500);
			assert.isTrue(plan.message.endsWith("…"));
		}),
	);
});
