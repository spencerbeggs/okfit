// A submit whose topic is that of an entry settle marked needs-resolution updates that entry's pull request instead of
// opening one: the agent's resolution of a conflict, or its fix for a failed check, rebuilt on the followed branch as
// one commit and pushed under settle's lease, the mark cleared and the checkout left holding the change as one local
// commit. Every other answer of the lease is its own outcome, and nothing is pushed.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { assert, layer } from "@effect/vitest";
import { GitFixture } from "@effected/git/testing";
import { Effect, Option } from "effect";
import { REASONS } from "../../src/settle/outcome.js";
import type { InFlightEntry, SubmitOutcome } from "../../src/submit/index.js";
import { submitCheckouts } from "../../src/submit/index.js";
import type { SettleGitHub, SettleWorld } from "../utils/settleWorld.js";
import {
	CONFLICT_EXAMPLE,
	LONG,
	pullOf,
	pushOnBranch,
	readIn,
	readRecord,
	settleIn,
	submittedEntry,
	writeRecord,
} from "../utils/settleWorld.js";
import {
	NOTE,
	fakeGitHub,
	makeWorld,
	optionsFor,
	seedKnowledge,
	submitPlatform,
	upstreamAdds,
} from "../utils/submitWorld.js";

const only = (outcomes: ReadonlyArray<SubmitOutcome>): SubmitOutcome => {
	assert.strictEqual(outcomes.length, 1, JSON.stringify(outcomes));
	return outcomes[0] as SubmitOutcome;
};

const git = (world: SettleWorld, args: ReadonlyArray<string>) =>
	GitFixture.git(world.checkout, [...args]).pipe(Effect.map((out) => out.trim()));
const remoteGit = (world: SettleWorld, args: ReadonlyArray<string>) =>
	GitFixture.git(world.remote.path, [...args]).pipe(Effect.map((out) => out.trim()));

/** The world after a real conflict settle resolved into the checkout: the entry marked, its file holding markers. */
const resolved = (world: SettleWorld, github: SettleGitHub) =>
	Effect.gen(function* () {
		yield* submittedEntry(world, github);
		yield* upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nOther.") });
		pullOf(github).standing = { status: "DIRTY" };
		const reports = yield* settleIn(world, github, "foreground");
		const outcome = reports[0]?._tag === "Settled" ? reports[0].outcomes[0] : undefined;
		assert.strictEqual(outcome?._tag, "NeedsResolution", JSON.stringify(reports));
		assert.match(readIn(world, "alpha/idea.md") ?? "", /^<{7}/m);
	});

/** The world after a failed required check settle marked: the entry's local commit still in the checkout. */
const checkFailed = (world: SettleWorld, github: SettleGitHub) =>
	Effect.gen(function* () {
		const entry = yield* submittedEntry(world, github);
		github.failedChecks.set(1, ["ci / test"]);
		yield* settleIn(world, github, "foreground");
		const marked = (yield* readRecord(world)).entries[0];
		assert.strictEqual(marked?.state, "needs-resolution");
		assert.deepStrictEqual(marked?.reason, Option.some(REASONS.checkFailed));
		return { ...entry, localCommit: marked?.localCommit ?? "" };
	});

/** The remote branch is exactly one commit on the remote's `main`. */
const oneCommitOnMain = (world: SettleWorld, branch: string) =>
	Effect.gen(function* () {
		assert.strictEqual(yield* remoteGit(world, ["rev-list", "--count", `main..${branch}`]), "1");
		assert.strictEqual(
			yield* remoteGit(world, ["rev-parse", `${branch}^1`]),
			yield* remoteGit(world, ["rev-parse", "main"]),
		);
	});

const updatedOf = (outcome: SubmitOutcome) => {
	if (outcome._tag !== "Updated") throw new Error(`not Updated: ${JSON.stringify(outcome)}`);
	return outcome;
};

layer(submitPlatform)("submitCheckouts: updating a marked entry", (it) => {
	it.effect("the conflict route: the resolved files under the same topic update the pull request", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* resolved(world, github);
			const resolution = NOTE("\n\nOther.\n\nMore.");
			yield* world.write("alpha/idea.md", resolution);
			const outcome = updatedOf(only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a"))));
			assert.deepStrictEqual(outcome, {
				_tag: "Updated",
				checkout: "kb",
				pr: 1,
				branch: "okf/fix-a",
				paths: ["alpha/idea.md"],
				checkoutMoved: true,
			});
			yield* oneCommitOnMain(world, "okf/fix-a");
			assert.strictEqual(yield* remoteGit(world, ["show", "okf/fix-a:alpha/idea.md"]), resolution.trimEnd());
			assert.strictEqual(github.pulls.pulls.size, 1, "the same pull request");
			assert.strictEqual(github.pulls.calls.filter((call) => call === "upsert").length, 1, "never a second upsert");
			assert.deepStrictEqual(github.pulls.autoMerge.at(-1), { number: 1, method: "squash" }, "auto-merge again");
			assert.strictEqual(github.pulls.autoMerge.length, 2);

			const file = yield* readRecord(world);
			assert.lengthOf(file.entries, 1, "never a second entry for the topic");
			const entry = file.entries[0] as InFlightEntry;
			assert.strictEqual(entry.state, "open");
			assert.deepStrictEqual(entry.reason, Option.none());
			assert.deepStrictEqual(entry.conflictPaths, []);
			assert.deepStrictEqual(entry.pushedCommit, Option.some(yield* world.remote.head("okf/fix-a")));
			assert.deepStrictEqual(file.conflicted, []);
			// The checkout holds the change as one local commit on the followed branch, nothing left as working changes.
			assert.strictEqual(yield* world.branch, "okf/local");
			assert.strictEqual(yield* world.localCommits, 1);
			assert.strictEqual(entry.localCommit, yield* git(world, ["rev-parse", "HEAD"]));
			assert.strictEqual(yield* git(world, ["status", "--porcelain"]), "");
			assert.strictEqual(readIn(world, "alpha/idea.md"), resolution);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("the check-failed route: the fix and the old change pushed as one commit, one local commit", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* checkFailed(world, github);
			// The caps start over once the agent made a new commit.
			yield* writeRecord(world, [
				{ ...((yield* readRecord(world)).entries[0] as InFlightEntry), repairs: 3, requeues: 3, rejections: 7 },
			]);
			yield* world.write("alpha/idea.md", NOTE("\n\nMore.\n\nFixed."));
			const outcome = updatedOf(only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a"))));
			assert.isTrue(outcome.checkoutMoved);
			yield* oneCommitOnMain(world, "okf/fix-a");
			const pushed = yield* remoteGit(world, ["show", "okf/fix-a:alpha/idea.md"]);
			assert.include(pushed, "More.");
			assert.include(pushed, "Fixed.");

			const after = (yield* readRecord(world)).entries[0] as InFlightEntry;
			assert.strictEqual(after.state, "open");
			assert.deepStrictEqual([after.repairs, after.requeues, after.rejections], [0, 0, 0]);
			// The old local commit is replaced by one new one holding both, right on the followed branch.
			const head = yield* git(world, ["rev-parse", "HEAD"]);
			assert.notStrictEqual(head, entry.localCommit);
			assert.strictEqual(after.localCommit, head);
			assert.strictEqual(
				yield* git(world, ["rev-parse", "HEAD~1"]),
				yield* git(world, ["rev-parse", "refs/remotes/origin/main"]),
			);
			assert.strictEqual(yield* world.localCommits, 1);
			assert.strictEqual(yield* git(world, ["status", "--porcelain"]), "");
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("the baseline: a document showing a conflict example, resolved by the agent, is clear and updates", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* seedKnowledge(world, { "alpha/long.md": LONG({ 1: CONFLICT_EXAMPLE }) });
			yield* world.write("alpha/long.md", LONG({ 1: CONFLICT_EXAMPLE, 11: "Mine eleven." }));
			yield* submittedEntry(world, github, "fix-a", "\n\nMore.");
			yield* upstreamAdds(world, { "alpha/long.md": LONG({ 1: CONFLICT_EXAMPLE, 11: "Theirs eleven." }) });
			pullOf(github).standing = { status: "DIRTY" };
			yield* settleIn(world, github, "foreground");
			assert.deepStrictEqual((yield* readRecord(world)).conflicted, [{ path: "alpha/long.md", baseline: 2 }]);
			yield* world.write("alpha/long.md", LONG({ 1: CONFLICT_EXAMPLE, 11: "Both eleven." }));
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.strictEqual(outcome._tag, "Updated", JSON.stringify(outcome));
			assert.deepStrictEqual((yield* readRecord(world)).conflicted, []);
			assert.include(yield* remoteGit(world, ["show", "okf/fix-a:alpha/long.md"]), "Both eleven.");
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("the base moved again: Conflict, nothing pushed; the checkout resolved onto the new base again", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* resolved(world, github);
			const before = yield* world.remote.head("okf/fix-a");
			yield* world.write("alpha/idea.md", NOTE("\n\nOther.\n\nMore."));
			yield* upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nOther again.") });
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.deepStrictEqual(outcome, { _tag: "Conflict", checkout: "kb", paths: ["alpha/idea.md"] });
			assert.strictEqual(yield* world.remote.head("okf/fix-a"), before, "nothing pushed");
			// The agent's resolution is carried onto the new base, clashing where the base moved: markers again, listed.
			const text = readIn(world, "alpha/idea.md") ?? "";
			assert.match(text, /^<{7}/m);
			assert.include(text, "Other again.");
			assert.include(text, "More.");
			const file = yield* readRecord(world);
			assert.strictEqual(file.entries[0]?.state, "needs-resolution");
			assert.deepStrictEqual(file.entries[0]?.reason, Option.some(REASONS.conflict));
			assert.deepStrictEqual(
				file.conflicted.map((item) => item.path),
				["alpha/idea.md"],
			);
			assert.strictEqual(
				yield* git(world, ["rev-parse", "HEAD"]),
				yield* git(world, ["rev-parse", "refs/remotes/origin/main"]),
			);
			// The resolution the agent wrote stays saved under the git directory.
			const saved = readdirSync(join(world.checkout, ".git", "okfit-settle"));
			assert.isTrue(
				saved.some((name) => name.startsWith("unsubmitted-")),
				JSON.stringify(saved),
			);

			yield* world.write("alpha/idea.md", NOTE("\n\nOther again.\n\nMore."));
			const again = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.strictEqual(again._tag, "Updated", JSON.stringify(again));
			yield* oneCommitOnMain(world, "okf/fix-a");
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("a person's commit on the branch: Refused foreign-commit, nothing pushed, the mark kept", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* checkFailed(world, github);
			const person = yield* pushOnBranch(world, "okf/fix-a", { "alpha/other.md": NOTE("\n\nTheirs.") });
			yield* world.write("alpha/idea.md", NOTE("\n\nMore.\n\nFixed."));
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.strictEqual(outcome._tag, "Refused", JSON.stringify(outcome));
			if (outcome._tag === "Refused") {
				assert.strictEqual(outcome.code, "foreign-commit");
				assert.strictEqual(
					outcome.message,
					"the pull request's branch holds a commit okfit did not push, so okfit will not update it; fix the pull request by hand, or drop the entry with okfit bundles settle kb --drop fix-a",
				);
			}
			assert.strictEqual(yield* world.remote.head("okf/fix-a"), person, "nothing pushed");
			assert.strictEqual((yield* readRecord(world)).entries[0]?.state, "needs-resolution");
			assert.include(readIn(world, "alpha/idea.md") ?? "", "Fixed.", "the fix is still a working change");
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("the pull request in the merge queue at the lease: Refused in-merge-queue, nothing pushed", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* checkFailed(world, github);
			const before = yield* world.remote.head("okf/fix-a");
			// The settle step's read and submit's own see it out of the queue; the lease's re-read finds it queued.
			github.pulls.control.mergeStates.set(1, [{}, {}, { queue: "QUEUED" }]);
			yield* world.write("alpha/idea.md", NOTE("\n\nMore.\n\nFixed."));
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.strictEqual(outcome._tag, "Refused", JSON.stringify(outcome));
			if (outcome._tag === "Refused") {
				assert.strictEqual(outcome.code, "in-merge-queue");
				assert.strictEqual(
					outcome.message,
					"the pull request is in the merge queue, so okfit will not push to it; nothing was pushed, so submit again once it leaves the queue",
				);
			}
			assert.deepStrictEqual(github.pulls.control.mergeStates.get(1), [], "the lease read it");
			assert.strictEqual(yield* world.remote.head("okf/fix-a"), before, "nothing pushed");
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("the branch gone from the remote: Refused pull-request-not-open, nothing pushed", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* checkFailed(world, github);
			yield* remoteGit(world, ["branch", "-D", "okf/fix-a"]);
			yield* world.write("alpha/idea.md", NOTE("\n\nMore.\n\nFixed."));
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.strictEqual(outcome._tag, "Refused", JSON.stringify(outcome));
			if (outcome._tag === "Refused") {
				assert.strictEqual(outcome.code, "pull-request-not-open");
				assert.strictEqual(
					outcome.message,
					"the pull request was merged or closed, or its branch deleted, since settle read it; nothing was pushed, so submit again for settle to land or withdraw it",
				);
			}
			assert.deepStrictEqual(yield* world.remoteHeads, ["main"], "nothing pushed");
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("a marked entry naming a branch okfit does not name for its topic is never pushed to", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* checkFailed(world, github);
			const marked = (yield* readRecord(world)).entries[0] as InFlightEntry;
			yield* writeRecord(world, [{ ...marked, branch: "main" }]);
			yield* world.write("alpha/idea.md", NOTE("\n\nMore.\n\nFixed."));
			const main = yield* world.remote.head("main");
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.notStrictEqual(outcome._tag, "Updated", JSON.stringify(outcome));
			assert.notStrictEqual(outcome._tag, "Submitted", JSON.stringify(outcome));
			assert.strictEqual(yield* world.remote.head("main"), main, "main never pushed to");
			assert.strictEqual(yield* world.remote.head("okf/fix-a"), entry.pushedCommit.pipe(Option.getOrThrow));
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("an open entry with a reason is no mark: a same-topic submit is Held as released, nothing pushed", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			yield* writeRecord(world, [{ ...entry, reason: Option.some(REASONS.alreadyOnBase) }]);
			const before = yield* world.remote.head("okf/fix-a");
			yield* world.write("alpha/idea.md", NOTE("\n\nMore.\n\nAnd more."));
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.deepStrictEqual(outcome, { _tag: "Held", checkout: "kb", behind: 1 });
			assert.strictEqual(yield* world.remote.head("okf/fix-a"), before);
			assert.isFalse(existsSync(join(world.checkout, ".git", "okfit-settle")), "nothing moved");
		}).pipe(Effect.provide(github.layer));
	});
});
