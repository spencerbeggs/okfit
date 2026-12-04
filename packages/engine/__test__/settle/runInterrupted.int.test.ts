/**
 * @module-tag int
 */

// A foreground settle whose checkout move stops at its switch, or just after it, leaves a checkout the next run
// finishes: before the switch nothing in the checkout changed and the record still holds every entry; after it, the
// commits the rebuild made were recorded (`built`) before the switch, so the next run never refuses them as strays.
import { assert, layer } from "@effect/vitest";
import { Git, GitCommandError } from "@effected/git";
import { GitFixture } from "@effected/git/testing";
import { Effect } from "effect";
import type { InFlightEntry } from "../../src/submit/index.js";
import type { SettleGitHub, SettleWorld } from "../utils/settleWorld.js";
import {
	addPull,
	checkoutState,
	fetchMain,
	localEntry,
	mergePull,
	readIn,
	readRecord,
	settleIn,
	settledOf,
	writeRecord,
} from "../utils/settleWorld.js";
import { NOTE, fakeGitHub, makeWorld, submitPlatform, upstreamAdds } from "../utils/submitWorld.js";

const fault = (args: ReadonlyArray<string>, cwd: string) =>
	Effect.fail(GitCommandError.make({ kind: "failed", args: [...args], cwd, exitCode: 1, stderr: "fault\n" }));

/** fix-a (merged, PR #1) and fix-b (open, PR #2), each a local commit in the checkout; upstream holds fix-a's change. */
const twoLocal = (world: SettleWorld, github: SettleGitHub) =>
	Effect.gen(function* () {
		const landed = yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nMore.") }, 1);
		const kept = yield* localEntry(world, "fix-b", { "beta/idea.md": NOTE("\n\nMine.") }, 2);
		addPull(github, 1, "fix-a", landed.localCommit);
		addPull(github, 2, "fix-b", kept.localCommit, { review: "REVIEW_REQUIRED" });
		mergePull(github, 1);
		yield* writeRecord(world, [landed, kept]);
		yield* upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nMore.") });
		return { landed, kept };
	});

const head = (world: SettleWorld) =>
	GitFixture.git(world.checkout, ["rev-parse", "HEAD"]).pipe(Effect.map((out) => out.trim()));

/** The next run, with no fault: fix-a lands, fix-b stays as the one local commit HEAD holds, `built` emptied. */
const nextRunCompletes = (world: SettleWorld, github: SettleGitHub, kept: InFlightEntry) =>
	Effect.gen(function* () {
		const outcomes = settledOf(yield* settleIn(world, github, "foreground")).outcomes;
		assert.deepStrictEqual(outcomes[0], { _tag: "Landed", topic: "fix-a", pr: 1 }, JSON.stringify(outcomes));
		assert.strictEqual(outcomes[1]?._tag, "Waiting", JSON.stringify(outcomes));
		const file = yield* readRecord(world);
		assert.deepStrictEqual(
			file.entries.map((entry) => entry.topic),
			["fix-b"],
		);
		assert.strictEqual(file.entries[0]?.localCommit, yield* head(world));
		assert.notStrictEqual(file.entries[0]?.localCommit, kept.localCommit, "rebuilt on the new base");
		assert.deepStrictEqual(file.built, []);
		assert.strictEqual(readIn(world, "beta/idea.md"), NOTE("\n\nMine."));
	});

layer(submitPlatform)("settleCheckouts: a move interrupted at or after its switch", (it) => {
	it.effect(
		"a fault at the switch: the checkout byte-identical, every entry still recorded; the next run lands",
		() => {
			const github = fakeGitHub();
			return Effect.gen(function* () {
				const world = yield* makeWorld();
				const { landed, kept } = yield* twoLocal(world, github);
				// Settle's own fetch moves the tracking ref; everything else must stay as it is.
				yield* fetchMain(world);
				const before = yield* checkoutState(world);
				let asked = 0;
				const reports = yield* settleIn(world, github, "foreground").pipe(
					Effect.updateService(Git, (real) => ({
						...real,
						checkout: (cwd, ref, options) =>
							options?.force === true
								? Effect.suspend(() => {
										asked++;
										return fault(["checkout", ref], cwd);
									})
								: real.checkout(cwd, ref, options),
					})),
				);
				assert.strictEqual(asked, 1, "the switch was reached");
				const outcome = settledOf(reports).outcomes[0];
				assert.strictEqual(outcome?._tag, "Failed", JSON.stringify(reports));
				if (outcome?._tag === "Failed") assert.strictEqual(outcome.operation, "checkout");
				assert.deepStrictEqual(yield* checkoutState(world), before);
				const file = yield* readRecord(world);
				assert.deepStrictEqual(file.entries, [landed, kept]);
				yield* nextRunCompletes(world, github, kept);
			}).pipe(Effect.provide(github.layer));
		},
	);

	it.effect("a fault after the switch: the new commit was recorded first, so the next run completes the land", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const { kept } = yield* twoLocal(world, github);
			const reports = yield* settleIn(world, github, "foreground").pipe(
				Effect.updateService(Git, (real) => ({
					...real,
					// The index reset that ends a move, in the checkout itself: the switch has happened.
					reset: (cwd, options) =>
						cwd === world.checkout && options?.mode === "mixed"
							? fault(["reset", "--mixed"], cwd)
							: real.reset(cwd, options),
				})),
			);
			const outcome = settledOf(reports).outcomes[0];
			assert.strictEqual(outcome?._tag, "Failed", JSON.stringify(reports));
			if (outcome?._tag === "Failed") assert.strictEqual(outcome.operation, "index-reset");
			const moved = yield* head(world);
			const file = yield* readRecord(world);
			assert.deepStrictEqual(file.built, [moved], "HEAD's new commit is recorded");
			assert.notStrictEqual(moved, kept.localCommit, "the switch happened");
			yield* nextRunCompletes(world, github, kept);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("HEAD that cannot be read at the end keeps every outcome already made and reports the read", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const kept = yield* localEntry(world, "fix-b", { "beta/idea.md": NOTE("\n\nMine.") }, 2);
			addPull(github, 2, "fix-b", kept.localCommit, { review: "REVIEW_REQUIRED" });
			yield* writeRecord(world, [kept]);
			const reports = yield* settleIn(world, github, "foreground").pipe(
				Effect.updateService(Git, (real) => ({
					...real,
					revParse: (cwd, ref) =>
						cwd === world.checkout && ref === "HEAD" ? fault(["rev-parse", ref], cwd) : real.revParse(cwd, ref),
				})),
			);
			const report = settledOf(reports);
			assert.deepStrictEqual(
				report.outcomes.map((outcome) => outcome._tag),
				["Waiting", "Failed"],
				JSON.stringify(report),
			);
			const read = report.outcomes[1];
			if (read?._tag === "Failed") {
				assert.strictEqual(read.topic, "");
				assert.strictEqual(read.operation, "head");
			}
			assert.strictEqual(report.behind, 0);
			assert.isFalse(report.pinDrift);
		}).pipe(Effect.provide(github.layer));
	});
});
