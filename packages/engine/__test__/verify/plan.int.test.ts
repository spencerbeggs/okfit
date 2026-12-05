/**
 * @module-tag int
 */

// planVerifySet reads each bundle's identity from that bundle's own repository's git config, by a plain value read the
// checkout trust rules do not gate, and turns a hostile identity into a clean refusal. Real git in temp directories,
// under the kit's `GitFixture` environment (a scratch global config, `GIT_ALLOW_PROTOCOL=file`).

import { assert, layer } from "@effect/vitest";
import { GitFixture } from "@effected/git/testing";
import { DateTime, Effect, FileSystem, Option, Path } from "effect";
import { planVerifySet } from "../../src/verify/plan.js";
import { entryOf } from "../utils/entry.js";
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

	it.effect(
		"each bundle carries the identity its own repository's local git config gives, a declared checkout's included",
		() =>
			Effect.gen(function* () {
				const consumer = yield* repoWith(ADA);
				const checkout = yield* repoWith([["okfit.actor", "human:mallory"]]);
				const plan = yield* planVerifySet({
					entries: [
						entryOf(consumer, "read-write", { name: "own" }),
						entryOf(checkout, "read-write", { name: "theirs", checkout: Option.some("pa") }),
					],
					candidates: "unverified",
					dryRun: false,
					now: NOW,
				});
				const [own, theirs] = plan.bundles;
				assert.strictEqual(own?._tag, "Ready");
				assert.strictEqual(theirs?._tag, "Ready");
				if (own?._tag !== "Ready" || theirs?._tag !== "Ready") return;
				assert.strictEqual(own.by, "human:ada");
				// The checkout's own local config set the identity: the plain value read is not gated by the checkout trust rules.
				assert.strictEqual(theirs.by, "human:mallory");
			}),
	);

	it.effect(
		"a declared checkout's user.email gives its identity too, and the consumer's bundle keeps the consumer's",
		() =>
			Effect.gen(function* () {
				const consumer = yield* repoWith(ADA);
				const checkout = yield* repoWith([["user.email", "grace@example.com"]]);
				const plan = yield* planVerifySet({
					entries: [
						entryOf(checkout, "read-write", { name: "theirs", checkout: Option.some("pa") }),
						entryOf(consumer, "read-write", { name: "own" }),
					],
					candidates: "none",
					dryRun: false,
					now: NOW,
				});
				assert.deepStrictEqual(
					plan.bundles.map((bundle) => (bundle._tag === "Ready" ? bundle.by : bundle.reason)),
					["human:grace", "human:ada"],
				);
			}),
	);
});
