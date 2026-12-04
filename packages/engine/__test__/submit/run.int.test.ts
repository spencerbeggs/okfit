/**
 * @module-tag int
 */

// submitCheckouts end to end over a local bare remote: the knowledge repository is a GitFixture remote, the consumer
// a real repository declaring a writable clone of it, GitHub a fake PullRequest plus recorded empty branch rules.
// Every case ends by checking the consumer's own HEAD, index and refs are untouched: submit never writes there.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, layer } from "@effect/vitest";
import { Git } from "@effected/git";
import { GitFixture } from "@effected/git/testing";
import { GitHubFixtures } from "@effected/github";
import { Effect, Layer, Option } from "effect";
import type { SubmitOutcome } from "../../src/submit/index.js";
import { submitCheckouts } from "../../src/submit/index.js";
import {
	NOTE,
	REPOSITORY_ROUTE,
	fakeGitHub,
	makeWorld,
	optionsFor,
	repoState,
	submitPlatform,
} from "../utils/submitWorld.js";

type World = Effect.Success<ReturnType<typeof makeWorld>>;

const only = (outcomes: ReadonlyArray<SubmitOutcome>): SubmitOutcome => {
	assert.strictEqual(outcomes.length, 1, JSON.stringify(outcomes));
	return outcomes[0] as SubmitOutcome;
};

const consumerUntouched = (world: World) =>
	Effect.gen(function* () {
		assert.deepStrictEqual(yield* world.consumerUnchanged, world.consumerBefore, "the consumer repository changed");
	});

layer(submitPlatform)("submitCheckouts", (it) => {
	it.effect("a fresh submit opens one PR with auto-merge and leaves the checkout on okf/local", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.strictEqual(outcome._tag, "Submitted", JSON.stringify(outcome));
			if (outcome._tag === "Submitted") {
				assert.deepStrictEqual(outcome.pr, Option.some({ number: 1, url: "https://github.com/o/kb/pull/1" }));
				assert.strictEqual(outcome.branch, "okf/fix-a");
				assert.deepStrictEqual(outcome.paths, ["alpha/idea.md"]);
				assert.isFalse(outcome.waitingOnApproval);
				assert.strictEqual(outcome.pushed, yield* world.remote.head("okf/fix-a"));
			}
			assert.deepStrictEqual(yield* world.remoteHeads, ["main", "okf/fix-a"]);
			assert.deepStrictEqual(
				github.pulls.calls.filter((call) => call === "upsert"),
				["upsert"],
			);
			assert.deepStrictEqual(github.pulls.autoMerge, [{ number: 1, method: "squash" }]);
			assert.deepStrictEqual(github.pulls.pulls.get(1)?.info.base, "main");
			// The pushed commit carries the edit, the regenerated index, the title and the topic trailer; no consumer
			// trailer, since this consumer names no repository whose visibility could be read.
			const message = yield* GitFixture.git(world.remote.path, ["log", "-1", "--format=%B", "okf/fix-a"]);
			assert.strictEqual(message, "Edit for fix-a\n\nOkfit-Topic: fix-a");
			assert.notInclude(
				github.requested.map((call) => call.route),
				REPOSITORY_ROUTE,
				"no visibility read without a consumer repository",
			);
			const shown = yield* GitFixture.git(world.remote.path, ["show", "okf/fix-a:alpha/idea.md"]);
			assert.include(shown, "More.");
			const files = yield* GitFixture.git(world.remote.path, ["ls-tree", "-r", "--name-only", "okf/fix-a"]);
			assert.include(files.split("\n"), "alpha/index.md");
			// The checkout reads its own change, as one local commit on okf/local, with nothing left over.
			assert.strictEqual(yield* world.branch, "okf/local");
			assert.strictEqual(yield* world.localCommits, 1);
			assert.include(readFileSync(join(world.checkout, "alpha/idea.md"), "utf8"), "More.");
			assert.strictEqual(yield* GitFixture.git(world.checkout, ["status", "--porcelain"]), "");
			const record = yield* world.record;
			assert.deepStrictEqual(
				record.entries.map((entry) => [entry.topic, entry.branch, entry.pr, entry.paths]),
				[["fix-a", "okf/fix-a", 1, ["alpha/idea.md"]]],
			);
			assert.deepStrictEqual(
				yield* GitFixture.git(world.checkout, ["branch", "--list", "okfit-submit/*"]),
				"",
				"the replay branch is gone",
			);
			yield* consumerUntouched(world);
		}).pipe(Effect.provide(github.layer));
	});

	// The consumer trailer names the consumer repository only when GitHub says it is public: a private consumer's name
	// must never land in the knowledge repository's history, and an unknown visibility counts as private.
	const pushedMessage = (repository: unknown) => {
		const github = fakeGitHub({ repository });
		return Effect.gen(function* () {
			const world = yield* makeWorld("", { consumerRepo: "o/app" });
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			assert.strictEqual(only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")))._tag, "Submitted");
			const read = github.requested.filter((call) => call.route === REPOSITORY_ROUTE);
			assert.deepStrictEqual(
				read.map((call) => call.params),
				[{ owner: "o", repo: "app" }],
				"the consumer's visibility is read once",
			);
			return yield* GitFixture.git(world.remote.path, ["log", "-1", "--format=%B", "okf/fix-a"]);
		}).pipe(Effect.provide(github.layer));
	};

	it.effect("a public consumer is named in the Okfit-Consumer trailer", () =>
		Effect.gen(function* () {
			const message = yield* pushedMessage({ private: false, visibility: "public" });
			assert.strictEqual(message, "Edit for fix-a\n\nOkfit-Topic: fix-a\nOkfit-Consumer: github.com/o/app");
		}),
	);

	it.effect("a private consumer is never named; the topic trailer stays", () =>
		Effect.gen(function* () {
			const message = yield* pushedMessage({ private: true, visibility: "private" });
			assert.strictEqual(message, "Edit for fix-a\n\nOkfit-Topic: fix-a");
		}),
	);

	it.effect("an internal consumer is never named", () =>
		Effect.gen(function* () {
			const message = yield* pushedMessage({ private: false, visibility: "internal" });
			assert.strictEqual(message, "Edit for fix-a\n\nOkfit-Topic: fix-a");
		}),
	);

	it.effect("a visibility GitHub will not answer is never named", () =>
		Effect.gen(function* () {
			const message = yield* pushedMessage(GitHubFixtures.failure({ status: 404, body: { message: "Not Found" } }));
			assert.strictEqual(message, "Edit for fix-a\n\nOkfit-Topic: fix-a");
		}),
	);

	it.effect("a re-run with no new edits is AlreadyOpen; with new edits on the same topic it is Held, unpushed", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			assert.strictEqual(only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")))._tag, "Submitted");
			const again = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.deepStrictEqual(again, { _tag: "AlreadyOpen", checkout: "kb", pr: 1 });

			const tip = yield* world.remote.head("okf/fix-a");
			yield* world.write("alpha/idea.md", NOTE("\n\nMore.\n\nAnd more."));
			const held = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.deepStrictEqual(held, { _tag: "Held", checkout: "kb", behind: 1 });
			assert.strictEqual(yield* world.remote.head("okf/fix-a"), tip, "nothing is pushed onto the open branch");
			assert.deepStrictEqual(yield* world.remoteHeads, ["main", "okf/fix-a"]);
			assert.strictEqual(github.pulls.calls.filter((call) => call === "upsert").length, 1);
			assert.strictEqual(yield* world.localCommits, 1);
			yield* consumerUntouched(world);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("new disjoint edits on the topic of an approval-waiting PR are Held behind it, never a second PR", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			assert.strictEqual(only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")))._tag, "Submitted");
			const pull = github.pulls.pulls.get(1);
			if (pull !== undefined) pull.standing = { review: "REVIEW_REQUIRED" };
			yield* world.write("beta/idea.md", NOTE("\n\nBeta."));
			const held = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.deepStrictEqual(held, { _tag: "Held", checkout: "kb", behind: 1 });
			assert.deepStrictEqual(yield* world.remoteHeads, ["main", "okf/fix-a"]);
			yield* consumerUntouched(world);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("a new topic behind a queued PR is Held", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			assert.strictEqual(only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")))._tag, "Submitted");
			const pull = github.pulls.pulls.get(1);
			if (pull !== undefined) pull.standing = { queue: "QUEUED" };
			yield* world.write("beta/idea.md", NOTE("\n\nBeta."));
			const held = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-b")));
			assert.deepStrictEqual(held, { _tag: "Held", checkout: "kb", behind: 1 });
			assert.deepStrictEqual(yield* world.remoteHeads, ["main", "okf/fix-a"]);
			yield* consumerUntouched(world);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("a disjoint new topic goes out beside an approval-waiting PR; an overlapping one is Held", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			assert.strictEqual(only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")))._tag, "Submitted");
			const pull = github.pulls.pulls.get(1);
			if (pull !== undefined) pull.standing = { review: "REVIEW_REQUIRED" };

			yield* world.write("alpha/idea.md", NOTE("\n\nMore.\n\nOverlap."));
			const overlapping = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-c")));
			assert.deepStrictEqual(overlapping, { _tag: "Held", checkout: "kb", behind: 1 });
			yield* GitFixture.git(world.checkout, ["checkout", "--", "alpha/idea.md"]);

			yield* world.write("beta/idea.md", NOTE("\n\nBeta."));
			const second = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-b")));
			assert.strictEqual(second._tag, "Submitted", JSON.stringify(second));
			if (second._tag === "Submitted") assert.strictEqual(second.branch, "okf/fix-b");
			assert.deepStrictEqual(yield* world.remoteHeads, ["main", "okf/fix-a", "okf/fix-b"]);
			// The second PR is built on origin/main alone: it does not carry the first change.
			const firstEdit = yield* GitFixture.git(world.remote.path, ["show", "okf/fix-b:alpha/idea.md"]);
			assert.notInclude(firstEdit, "More.");
			assert.deepStrictEqual(
				(yield* world.record).entries.map((entry) => entry.topic),
				["fix-a", "fix-b"],
			);
			assert.strictEqual(yield* world.localCommits, 2);
			assert.include(readFileSync(join(world.checkout, "alpha/idea.md"), "utf8"), "More.");
			assert.include(readFileSync(join(world.checkout, "beta/idea.md"), "utf8"), "Beta.");
			yield* consumerUntouched(world);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("a push whose PR never opened is reused by the re-run: one branch, the PR upserted on it", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			github.pulls.control.failUpsert = 1;
			const failed = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.strictEqual(failed._tag, "Failed", JSON.stringify(failed));
			assert.deepStrictEqual(yield* world.remoteHeads, ["main", "okf/fix-a"], "the push happened");
			assert.strictEqual(yield* world.branch, "main", "the checkout did not move");
			assert.deepStrictEqual((yield* world.record).entries, []);
			const pushed = yield* world.remote.head("okf/fix-a");

			const retried = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.strictEqual(retried._tag, "Submitted", JSON.stringify(retried));
			if (retried._tag === "Submitted") {
				assert.strictEqual(retried.branch, "okf/fix-a");
				assert.strictEqual(retried.pushed, pushed);
			}
			assert.deepStrictEqual(yield* world.remoteHeads, ["main", "okf/fix-a"], "no second branch");
			assert.strictEqual(yield* world.remote.head("okf/fix-a"), pushed, "the branch was not pushed to");
			assert.strictEqual(github.pulls.calls.filter((call) => call === "upsert").length, 2);
			assert.strictEqual(github.pulls.pulls.size, 1);
			assert.strictEqual(yield* world.branch, "okf/local");
			yield* consumerUntouched(world);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("an edit the agent makes while the submit waits on GitHub is kept: the checkout is not moved", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			github.pulls.control.onUpsert = world.write("beta/idea.md", NOTE("\n\nWritten mid-submit."));
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.strictEqual(outcome._tag, "Submitted", JSON.stringify(outcome));
			if (outcome._tag === "Submitted") assert.isFalse(outcome.checkoutMoved);
			assert.include(readFileSync(join(world.checkout, "beta/idea.md"), "utf8"), "Written mid-submit.");
			assert.include(readFileSync(join(world.checkout, "alpha/idea.md"), "utf8"), "More.");
			assert.strictEqual(yield* world.branch, "main", "the checkout stayed where it was");
			assert.deepStrictEqual(
				(yield* world.record).entries.map((entry) => [entry.topic, entry.pr, entry.localCommit]),
				[["fix-a", 1, ""]],
				"the open PR is recorded, with no local commit",
			);
			// The next submit sees the same change still in flight and holds the edits behind it.
			github.pulls.control.onUpsert = undefined;
			const next = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-b")));
			assert.deepStrictEqual(next, { _tag: "Held", checkout: "kb", behind: 1 });
			yield* consumerUntouched(world);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect(
		"off okf/local with an in-flight local commit, a submit is Refused(checkout-moved) and pushes nothing",
		() => {
			const github = fakeGitHub();
			return Effect.gen(function* () {
				const world = yield* makeWorld();
				yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
				assert.strictEqual(only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")))._tag, "Submitted");
				const pull = github.pulls.pulls.get(1);
				if (pull !== undefined) pull.standing = { review: "REVIEW_REQUIRED" };
				const local = yield* GitFixture.git(world.checkout, ["rev-parse", "okf/local"]);
				yield* GitFixture.git(world.checkout, ["switch", "-q", "main"]);
				yield* world.write("beta/idea.md", NOTE("\n\nBeta."));
				const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-b")));
				assert.strictEqual(outcome._tag, "Refused", JSON.stringify(outcome));
				if (outcome._tag === "Refused") {
					assert.strictEqual(outcome.code, "checkout-moved");
					assert.include(outcome.message, "git -C kb switch okf/local");
					assert.notInclude(outcome.message, world.checkout, "no absolute checkout path");
				}
				assert.deepStrictEqual(yield* world.remoteHeads, ["main", "okf/fix-a"]);
				assert.strictEqual(yield* GitFixture.git(world.checkout, ["rev-parse", "okf/local"]), local, "okf/local kept");
				assert.strictEqual(yield* world.branch, "main");
				yield* consumerUntouched(world);
			}).pipe(Effect.provide(github.layer));
		},
	);

	it.effect("an in-flight local commit whose okf/local was deleted still refuses: Refused(checkout-moved)", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			assert.strictEqual(only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")))._tag, "Submitted");
			const pull = github.pulls.pulls.get(1);
			if (pull !== undefined) pull.standing = { review: "REVIEW_REQUIRED" };
			yield* GitFixture.git(world.checkout, ["switch", "-q", "main"]);
			yield* GitFixture.git(world.checkout, ["branch", "-q", "-D", "okf/local"]);
			yield* world.write("beta/idea.md", NOTE("\n\nBeta."));
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-b")));
			assert.strictEqual(outcome._tag, "Refused", JSON.stringify(outcome));
			if (outcome._tag === "Refused") assert.strictEqual(outcome.code, "checkout-moved");
			assert.deepStrictEqual(yield* world.remoteHeads, ["main", "okf/fix-a"]);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("on okf/local reset to origin, a lost in-flight local commit refuses: Refused(checkout-moved)", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			assert.strictEqual(only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")))._tag, "Submitted");
			const pull = github.pulls.pulls.get(1);
			if (pull !== undefined) pull.standing = { review: "REVIEW_REQUIRED" };
			yield* GitFixture.git(world.checkout, ["reset", "-q", "--hard", "origin/main"]);
			assert.strictEqual(yield* world.branch, "okf/local", "control: still on okf/local");
			yield* world.write("beta/idea.md", NOTE("\n\nBeta."));
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-b")));
			assert.strictEqual(outcome._tag, "Refused", JSON.stringify(outcome));
			if (outcome._tag === "Refused") {
				assert.strictEqual(outcome.code, "checkout-moved");
				assert.include(outcome.message, "okf/fix-a");
				const lost = (yield* world.record).entries[0]?.localCommit ?? "";
				assert.lengthOf(lost, 40);
				assert.include(outcome.message, `(${lost.slice(0, 12)})`, "the lost commit is named so it can be restored");
			}
			assert.deepStrictEqual(yield* world.remoteHeads, ["main", "okf/fix-a"], "nothing pushed");
			assert.strictEqual(github.pulls.calls.filter((call) => call === "upsert").length, 1);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("an okf/local beyond origin with nothing in flight is never reset: Refused(checkout-moved)", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			assert.strictEqual(only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")))._tag, "Submitted");
			// Nothing in flight any more, though okf/local still holds the commit: the record was emptied by hand. (A merged
			// entry no longer leaves the record silently; settle lands it and moves the checkout, settleStep.int.test.ts.)
			writeFileSync(
				join(world.checkout, ".git", "okfit-submit.json"),
				JSON.stringify({ version: 2, entries: [], conflicted: [] }),
			);
			const local = yield* GitFixture.git(world.checkout, ["rev-parse", "okf/local"]);
			yield* GitFixture.git(world.checkout, ["switch", "-q", "main"]);
			yield* world.write("beta/idea.md", NOTE("\n\nBeta."));
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-b")));
			assert.strictEqual(outcome._tag, "Refused", JSON.stringify(outcome));
			if (outcome._tag === "Refused") assert.strictEqual(outcome.code, "checkout-moved");
			assert.strictEqual(yield* GitFixture.git(world.checkout, ["rev-parse", "okf/local"]), local, "okf/local kept");
			assert.deepStrictEqual((yield* world.record).entries, []);
			assert.deepStrictEqual(yield* world.remoteHeads, ["main", "okf/fix-a"]);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect(
		"a detached HEAD holding an unpublished commit is Refused(checkout-moved), naming it; nothing is touched",
		() => {
			const github = fakeGitHub();
			return Effect.gen(function* () {
				const world = yield* makeWorld();
				yield* world.write("beta/idea.md", NOTE("\n\nLocal only."));
				yield* GitFixture.git(world.checkout, ["commit", "-qam", "local only"]);
				const c1 = yield* GitFixture.git(world.checkout, ["rev-parse", "HEAD"]);
				yield* GitFixture.git(world.checkout, ["switch", "-q", "--detach", "HEAD"]);
				yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
				const before = yield* repoState(world.checkout);
				const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
				assert.strictEqual(outcome._tag, "Refused", JSON.stringify(outcome));
				if (outcome._tag === "Refused") {
					assert.strictEqual(outcome.code, "checkout-moved");
					assert.include(outcome.message, c1.slice(0, 12), "the unpublished commit is named");
					assert.include(outcome.message, "push them or drop them");
				}
				assert.deepStrictEqual(yield* repoState(world.checkout), before);
				assert.strictEqual(yield* GitFixture.git(world.checkout, ["rev-parse", "HEAD"]), c1);
				assert.strictEqual(yield* world.branch, "HEAD", "still detached");
				assert.deepStrictEqual(yield* world.remoteHeads, ["main"], "nothing pushed");
				assert.deepStrictEqual(
					github.pulls.calls.filter((call) => call === "upsert"),
					[],
				);
				yield* consumerUntouched(world);
			}).pipe(Effect.provide(github.layer));
		},
	);

	it.effect("a named branch holding an unpublished commit is Refused(checkout-moved); nothing is pushed", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* GitFixture.git(world.checkout, ["switch", "-q", "-c", "side"]);
			yield* world.write("beta/idea.md", NOTE("\n\nLocal only."));
			yield* GitFixture.git(world.checkout, ["commit", "-qam", "local only"]);
			const c1 = yield* GitFixture.git(world.checkout, ["rev-parse", "HEAD"]);
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			const before = yield* repoState(world.checkout);
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.strictEqual(outcome._tag, "Refused", JSON.stringify(outcome));
			if (outcome._tag === "Refused") {
				assert.strictEqual(outcome.code, "checkout-moved");
				assert.include(outcome.message, c1.slice(0, 12));
			}
			assert.deepStrictEqual(yield* repoState(world.checkout), before);
			assert.strictEqual(yield* world.branch, "side");
			assert.deepStrictEqual(yield* world.remoteHeads, ["main"]);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("control: a detached HEAD at the pin with only working-tree edits submits and moves", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* GitFixture.git(world.checkout, ["switch", "-q", "--detach", "origin/main"]);
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.strictEqual(outcome._tag, "Submitted", JSON.stringify(outcome));
			if (outcome._tag === "Submitted") assert.isTrue(outcome.checkoutMoved);
			assert.deepStrictEqual(yield* world.remoteHeads, ["main", "okf/fix-a"]);
			assert.strictEqual(yield* world.branch, "okf/local");
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("an okf/local holding nothing beyond origin may be reset onto the new change", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* GitFixture.git(world.checkout, ["branch", "okf/local", "origin/main"]);
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.strictEqual(outcome._tag, "Submitted", JSON.stringify(outcome));
			if (outcome._tag === "Submitted") assert.isTrue(outcome.checkoutMoved);
			assert.strictEqual(yield* world.branch, "okf/local");
			assert.strictEqual(yield* world.localCommits, 1);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect(
		"the local commit stages each edited path literally: a file named beta/*.md stages no generated file",
		() => {
			const github = fakeGitHub();
			return Effect.gen(function* () {
				const world = yield* makeWorld();
				yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
				assert.strictEqual(only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")))._tag, "Submitted");
				const pull = github.pulls.pulls.get(1);
				if (pull !== undefined) pull.standing = { review: "REVIEW_REQUIRED" };
				yield* world.write("beta/*.md", NOTE("\n\nStarred."));
				yield* world.write("beta/index.md", "generated, never carried\n");
				const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-b")));
				assert.strictEqual(outcome._tag, "Submitted", JSON.stringify(outcome));
				if (outcome._tag === "Submitted") assert.isTrue(outcome.checkoutMoved);
				assert.strictEqual(yield* world.localCommits, 2);
				const committed = yield* GitFixture.git(world.checkout, ["show", "--name-only", "--format=", "HEAD"]);
				assert.deepStrictEqual(
					committed.split("\n").filter((line) => line !== ""),
					["beta/*.md"],
				);
				assert.strictEqual(
					yield* GitFixture.git(world.checkout, ["status", "--porcelain", "--", ":(literal)beta/index.md"]),
					"?? beta/index.md",
				);
			}).pipe(Effect.provide(github.layer));
		},
	);

	it.effect("no [contribute] is Refused(no-contribute) and nothing is touched or called", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld(null);
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			const before = yield* repoState(world.checkout);
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.strictEqual(outcome._tag, "Refused");
			if (outcome._tag === "Refused") assert.strictEqual(outcome.code, "no-contribute");
			assert.deepStrictEqual(yield* repoState(world.checkout), before);
			assert.strictEqual(github.counter.connects, 0);
			assert.deepStrictEqual(yield* world.remoteHeads, ["main"]);
			yield* consumerUntouched(world);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("a file:// origin is Refused(local-remote): nothing is pushed, touched or called", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld("", { localOrigin: true });
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			const before = yield* repoState(world.checkout);
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.strictEqual(outcome._tag, "Refused", JSON.stringify(outcome));
			if (outcome._tag === "Refused") assert.strictEqual(outcome.code, "local-remote");
			assert.deepStrictEqual(yield* repoState(world.checkout), before);
			assert.deepStrictEqual(yield* world.remoteHeads, ["main"]);
			assert.strictEqual(github.counter.connects, 0);
			yield* consumerUntouched(world);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect(
		"a local origin beside another refused key is Refused(untrusted-config), naming both, nothing touched",
		() => {
			const github = fakeGitHub();
			return Effect.gen(function* () {
				const world = yield* makeWorld("", { localOrigin: true });
				yield* GitFixture.git(world.checkout, ["config", "--local", "commit.template", ".gitmessage"]);
				yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
				const before = yield* repoState(world.checkout);
				const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
				assert.strictEqual(outcome._tag, "Refused", JSON.stringify(outcome));
				if (outcome._tag === "Refused") {
					assert.strictEqual(outcome.code, "untrusted-config");
					assert.include(outcome.message, "remote.origin.url");
					assert.include(outcome.message, "commit.template");
				}
				assert.deepStrictEqual(yield* repoState(world.checkout), before);
				assert.deepStrictEqual(yield* world.remoteHeads, ["main"]);
				assert.strictEqual(github.counter.connects, 0);
			}).pipe(Effect.provide(github.layer));
		},
	);

	it.effect("a push from a checkout off the followed branch is Submitted and the checkout is left as it is", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld('flow = "push"\n');
			yield* GitFixture.git(world.checkout, ["switch", "-q", "-c", "side"]);
			const head = yield* GitFixture.git(world.checkout, ["rev-parse", "HEAD"]);
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.strictEqual(outcome._tag, "Submitted", JSON.stringify(outcome));
			const main = yield* world.remote.head("main");
			if (outcome._tag === "Submitted") {
				assert.strictEqual(outcome.branch, "main");
				assert.strictEqual(outcome.pushed, main);
				assert.isFalse(outcome.checkoutMoved, "the checkout is not on the followed branch");
			}
			assert.include(yield* GitFixture.git(world.remote.path, ["show", "main:alpha/idea.md"]), "More.");
			assert.strictEqual(yield* world.branch, "side");
			assert.strictEqual(yield* GitFixture.git(world.checkout, ["rev-parse", "HEAD"]), head, "HEAD did not move");
			assert.include(readFileSync(join(world.checkout, "alpha/idea.md"), "utf8"), "More.", "the edit is still there");
			assert.strictEqual(
				yield* GitFixture.git(world.checkout, ["status", "--porcelain"]),
				" M alpha/idea.md",
				"still a working change",
			);
			yield* consumerUntouched(world);
		}).pipe(Effect.provide(github.layer));
	});

	// Only files under a bundle root the consumer may write are carried: everything else in the checkout (its root
	// okfit.toml, workflows, a README) is the knowledge repository's machinery, left in place and named.
	it.effect("changes outside every bundle root are left in place and named, never pushed", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const rootConfig = readFileSync(join(world.checkout, "okfit.toml"), "utf8");
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			yield* world.write("okfit.toml", `${rootConfig}# a local note\n`);
			yield* world.write("README.md", "# Knowledge\n");
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.strictEqual(outcome._tag, "Submitted", JSON.stringify(outcome));
			if (outcome._tag === "Submitted") {
				assert.deepStrictEqual(outcome.paths, ["alpha/idea.md"]);
				assert.deepStrictEqual(outcome.notCarried, ["README.md", "okfit.toml"]);
				// A tracked change outside the roots would be reset by the move onto okf/local, so the checkout stays put,
				// and the untracked README does not count: the move leaves it alone.
				assert.isFalse(outcome.checkoutMoved);
				assert.deepStrictEqual(outcome.keptBy, ["okfit.toml"]);
			}
			const files = yield* GitFixture.git(world.remote.path, ["ls-tree", "-r", "--name-only", "okf/fix-a"]);
			assert.notInclude(files.split("\n"), "README.md");
			assert.strictEqual(
				yield* GitFixture.git(world.remote.path, ["show", "okf/fix-a:okfit.toml"]),
				rootConfig.trimEnd(),
				"the root config went out unchanged",
			);
			assert.include(yield* GitFixture.git(world.remote.path, ["show", "okf/fix-a:alpha/idea.md"]), "More.");
			assert.include(readFileSync(join(world.checkout, "okfit.toml"), "utf8"), "# a local note");
			assert.strictEqual(readFileSync(join(world.checkout, "README.md"), "utf8"), "# Knowledge\n");
			assert.include(readFileSync(join(world.checkout, "alpha/idea.md"), "utf8"), "More.");
			yield* consumerUntouched(world);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("an untracked file outside the roots survives the move onto okf/local", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			yield* world.write("README.md", "# Knowledge\n");
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.strictEqual(outcome._tag, "Submitted", JSON.stringify(outcome));
			if (outcome._tag === "Submitted") {
				assert.deepStrictEqual(outcome.notCarried, ["README.md"]);
				assert.isTrue(outcome.checkoutMoved);
			}
			assert.strictEqual(yield* world.branch, "okf/local");
			assert.strictEqual(readFileSync(join(world.checkout, "README.md"), "utf8"), "# Knowledge\n");
			assert.strictEqual(yield* GitFixture.git(world.checkout, ["status", "--porcelain"]), "?? README.md");
			yield* consumerUntouched(world);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("only changes outside the roots is NothingToSubmit, naming them; nothing is pushed or called", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* world.write("README.md", "# Knowledge\n");
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.deepStrictEqual(outcome, {
				_tag: "NothingToSubmit",
				checkout: "kb",
				notCarried: ["README.md"],
				alreadyOn: Option.none(),
			});
			assert.deepStrictEqual(yield* world.remoteHeads, ["main"]);
			assert.strictEqual(github.counter.connects, 0);
			yield* consumerUntouched(world);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("a bundle the consumer narrowed to read is not carried, though its checkout is writable", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld("", { consumerExtra: '[bundles.beta]\npath = "kb/beta"\naccess = "read"\n' });
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			yield* world.write("beta/idea.md", NOTE("\n\nBeta."));
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.strictEqual(outcome._tag, "Submitted", JSON.stringify(outcome));
			if (outcome._tag === "Submitted") {
				assert.deepStrictEqual(outcome.paths, ["alpha/idea.md"]);
				assert.deepStrictEqual(outcome.notCarried, ["beta/idea.md"]);
			}
			assert.notInclude(yield* GitFixture.git(world.remote.path, ["show", "okf/fix-a:beta/idea.md"]), "Beta.");
			assert.include(readFileSync(join(world.checkout, "beta/idea.md"), "utf8"), "Beta.");
			yield* consumerUntouched(world);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("a push leaves a tracked change outside the roots in place and does not fast-forward over it", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld('flow = "push"\n');
			const rootConfig = readFileSync(join(world.checkout, "okfit.toml"), "utf8");
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			yield* world.write("okfit.toml", `${rootConfig}# a local note\n`);
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.strictEqual(outcome._tag, "Submitted", JSON.stringify(outcome));
			if (outcome._tag === "Submitted") {
				assert.deepStrictEqual(outcome.notCarried, ["okfit.toml"]);
				assert.isFalse(outcome.checkoutMoved);
			}
			assert.notInclude(yield* GitFixture.git(world.remote.path, ["show", "main:okfit.toml"]), "# a local note");
			assert.include(readFileSync(join(world.checkout, "okfit.toml"), "utf8"), "# a local note");
			yield* consumerUntouched(world);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("--check names what it would leave behind", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			yield* world.write("README.md", "# Knowledge\n");
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("", { check: true })));
			assert.strictEqual(outcome._tag, "Submitted", JSON.stringify(outcome));
			if (outcome._tag === "Submitted") {
				assert.deepStrictEqual(outcome.paths, ["alpha/idea.md"]);
				assert.deepStrictEqual(outcome.notCarried, ["README.md"]);
			}
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("--check touches nothing and calls nothing, and says it would submit", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			const before = yield* repoState(world.checkout);
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("", { check: true })));
			assert.strictEqual(outcome._tag, "Submitted", JSON.stringify(outcome));
			if (outcome._tag === "Submitted") {
				assert.isTrue(Option.isNone(outcome.pr));
				assert.deepStrictEqual(outcome.paths, ["alpha/idea.md"]);
			}
			assert.deepStrictEqual(yield* repoState(world.checkout), before);
			assert.strictEqual(github.counter.connects, 0);
			assert.deepStrictEqual(github.pulls.calls, []);
			assert.deepStrictEqual(yield* world.remoteHeads, ["main"]);
			yield* consumerUntouched(world);
		}).pipe(Effect.provide(github.layer));
	});
});

// The push flow: the first push loses a race (main moves between the replay and the push), the retry rebuilds on
// the moved main and lands. The fault layer sits over the live Git, outermost, as the kit says.
const raced = { remote: undefined as Effect.Success<ReturnType<typeof makeWorld>>["remote"] | undefined, pushes: 0 };
const faults = GitFixture.faults({
	push: (original, cwd, options) =>
		Effect.gen(function* () {
			raced.pushes++;
			if (raced.pushes === 1 && raced.remote !== undefined) {
				yield* raced.remote.push({ "beta/idea.md": NOTE("\n\nUpstream.") }, "upstream moves").pipe(Effect.orDie);
			}
			return yield* original(cwd, options);
		}),
});
const racedPlatform = faults.layer.pipe(Layer.provide(Git.layer), Layer.provideMerge(submitPlatform));

layer(racedPlatform)("submitCheckouts, push flow", (it) => {
	it.effect("a non-fast-forward on the first push is Submitted after one retry, and the checkout fast-forwards", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld('flow = "push"\n');
			raced.remote = world.remote;
			raced.pushes = 0;
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			assert.strictEqual(outcome._tag, "Submitted", JSON.stringify(outcome));
			assert.strictEqual(raced.pushes, 2, "one rejected push, one retry");
			const main = yield* world.remote.head("main");
			if (outcome._tag === "Submitted") {
				assert.strictEqual(outcome.branch, "main");
				assert.strictEqual(outcome.pushed, main);
				assert.isTrue(Option.isNone(outcome.pr));
				assert.isTrue(outcome.checkoutMoved);
			}
			assert.include(yield* GitFixture.git(world.remote.path, ["show", "main:alpha/idea.md"]), "More.");
			assert.include(yield* GitFixture.git(world.remote.path, ["show", "main:beta/idea.md"]), "Upstream.");
			assert.deepStrictEqual(yield* world.remoteHeads, ["main"]);
			assert.deepStrictEqual(github.pulls.calls, [], "the push flow opens no pull request");
			assert.strictEqual(yield* GitFixture.git(world.checkout, ["rev-parse", "HEAD"]), main);
			assert.strictEqual(yield* world.branch, "main");
			yield* consumerUntouched(world);
		}).pipe(Effect.provide(github.layer));
	});
});
