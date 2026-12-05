/**
 * @module-tag int
 */

// What rebuildEntry refuses before it fetches or pushes: a record is a file in the git directory, so a hostile one
// must not aim the force push at another branch or pull request, and the rebuild must hold exactly the entry's change.
import { assert, layer } from "@effect/vitest";
import type { GitSpawn } from "@effected/git/testing";
import { GitFixture } from "@effected/git/testing";
import { PullRequest, PullRequestHeadRepo, PullRequestInfo } from "@effected/github";
import { Effect, Fiber, Latch, Layer, Option } from "effect";
import { entryPatch } from "../../src/settle/change.js";
import { collectEdits } from "../../src/submit/index.js";
import type { SettleWorld } from "../utils/settleWorld.js";
import { jobFor, leftovers, rebuild, subcommandOf, submittedEntry } from "../utils/settleWorld.js";
import { NOTE, fakeGitHub, makeWorld, submitPlatform, upstreamAdds } from "../utils/submitWorld.js";

const MOVE = { "alpha/index.md": "# changed upstream\n" };

const clean = (world: SettleWorld) =>
	Effect.gen(function* () {
		assert.deepStrictEqual(yield* leftovers(world), { extraWorktrees: 0, refs: "", tracking: "" });
	});

layer(submitPlatform)("rebuildEntry, guards", (it) => {
	it.effect("a hostile record aimed at another branch is refused before anything is fetched or pushed", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			const release = yield* world.remote.push({ "alpha/release.md": NOTE("\n\nRelease.") }, "release", {
				branch: "release",
			});
			const hostile = { ...entry, branch: "release", pushedCommit: Option.some(release) };
			const pull = github.pulls.pulls.get(1);
			if (pull !== undefined) pull.info = PullRequestInfo.make({ ...pull.info, head: "release", headSha: release });
			yield* upstreamAdds(world, MOVE);
			const job = yield* jobFor(world);
			const error = yield* Effect.flip(rebuild(github, job, hostile));
			assert.strictEqual(error._tag, "MountGitError");
			assert.notInclude(error.message, "release", "record text is not echoed");
			assert.strictEqual(yield* world.remote.head("release"), release, "the other branch was not touched");
			// Neither entry point fetched the record's branch.
			const patchError = yield* Effect.flip(entryPatch(job, { ...hostile, localCommit: "" }));
			assert.strictEqual(patchError._tag, "MountGitError");
			const refs = yield* GitFixture.git(world.checkout, [
				"for-each-ref",
				"--format=%(refname)",
				"refs/remotes/origin/release",
			]);
			assert.strictEqual(refs.trim(), "", "nothing was fetched for the record's branch");
			yield* clean(world);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("a branch that is okfit's own shape but names the followed branch but for case is refused", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			yield* upstreamAdds(world, MOVE);
			// A followed branch that is okfit's own name for the topic but for its case.
			const job = { ...(yield* jobFor(world)), followed: "Okf/fix-a" };
			const error = yield* Effect.flip(rebuild(github, job, entry));
			assert.strictEqual(error._tag, "MountGitError");
			assert.include(error.message, "followed branch");
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("a branch of another shape, or a suffix other than -N, is refused", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			const job = yield* jobFor(world);
			for (const branch of [
				"okf/other",
				`${entry.branch}-1`,
				`${entry.branch}-x`,
				`${entry.branch}-02`,
				`${entry.branch}/`,
			]) {
				const error = yield* Effect.flip(rebuild(github, job, { ...entry, branch }));
				assert.strictEqual(error._tag, "MountGitError", branch);
			}
		}).pipe(Effect.provide(github.layer));
	});

	for (const [label, change] of [
		["another head branch", { head: "okf/other" }],
		["another base branch", { base: "release" }],
		["another repository's address", { url: "https://github.com/evil/kb/pull/1" }],
		[
			"a head in a fork",
			{ headRepo: Option.some(PullRequestHeadRepo.make({ owner: "evil", name: "kb", fork: true })) },
		],
		["a head repository that was deleted", { headRepo: Option.none() }],
	] as const) {
		it.effect(
			`a pull request with ${label} is refused after the lease fetch: nothing pushed, nothing left behind`,
			() => {
				const github = fakeGitHub();
				return Effect.gen(function* () {
					const world = yield* makeWorld();
					const entry = yield* submittedEntry(world, github);
					const before = yield* world.remote.head(entry.branch);
					const pull = github.pulls.pulls.get(1);
					if (pull !== undefined) pull.info = PullRequestInfo.make({ ...pull.info, ...change });
					yield* upstreamAdds(world, MOVE);
					const error = yield* Effect.flip(rebuild(github, yield* jobFor(world), entry));
					assert.strictEqual(error._tag, "MountGitError");
					assert.strictEqual(yield* world.remote.head(entry.branch), before);
					// A typed error after the worktree and the fetch: both are gone.
					yield* clean(world);
				}).pipe(Effect.provide(github.layer));
			},
		);
	}

	it.effect("the remote branch deleted: NotOpen, nothing left behind", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			yield* GitFixture.git(world.remote.path, ["branch", "-q", "-D", entry.branch]);
			yield* upstreamAdds(world, MOVE);
			assert.deepStrictEqual(yield* rebuild(github, yield* jobFor(world), entry), { _tag: "NotOpen" });
			yield* clean(world);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("an interrupted rebuild leaves no worktree, okfit-submit/ ref or tracking ref", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			yield* upstreamAdds(world, MOVE);
			const job = yield* jobFor(world);
			const reached = yield* Latch.make();
			const real = yield* Effect.service(PullRequest).pipe(Effect.provide(github.pulls.layer));
			// The pull request re-read hangs, after the worktree is made and the branch fetched.
			const pulls = Layer.succeed(PullRequest)({
				...real,
				get: () => reached.open.pipe(Effect.andThen(Effect.never)),
			});
			const fiber = yield* Effect.forkChild(rebuild(github, job, entry, { pulls }));
			yield* reached.await;
			const during = yield* leftovers(world);
			assert.strictEqual(during.extraWorktrees, 1, "control: the rebuild's worktree exists while it runs");
			assert.include(during.tracking, "refs/remotes/origin/okf/", "control: so does its tracking ref");
			yield* Fiber.interrupt(fiber);
			yield* clean(world);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("the followed branch already holds the change: Nothing, nothing pushed", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			const before = yield* world.remote.head(entry.branch);
			yield* upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nMore.") });
			const result = yield* rebuild(github, yield* jobFor(world), entry);
			assert.deepStrictEqual(result, { _tag: "Nothing" });
			assert.strictEqual(yield* world.remote.head(entry.branch), before);
			yield* clean(world);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("the agent's unsaved edits in the checkout are not in the pushed commit", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			yield* upstreamAdds(world, MOVE);
			const job = yield* jobFor(world);
			yield* world.write("beta/idea.md", NOTE("\n\nUnsaved agent edit."));
			yield* world.write("alpha/unsaved.md", NOTE("\n\nNew unsaved file."));
			const result = yield* rebuild(github, job, entry);
			assert.strictEqual(result._tag, "Pushed", JSON.stringify(result));
			const files = yield* GitFixture.git(world.remote.path, ["ls-tree", "-r", "--name-only", entry.branch]);
			assert.notInclude(files, "alpha/unsaved.md");
			const beta = yield* GitFixture.git(world.remote.path, ["show", `${entry.branch}:beta/idea.md`]);
			assert.notInclude(beta, "Unsaved");
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("a checkout mid-merge (unmerged index) does not stop the rebuild: its working tree is never read", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			yield* upstreamAdds(world, MOVE);
			const job = yield* jobFor(world);
			// Leave the checkout with conflicted paths: any read of its work tree as a patch fails on them.
			const dir = world.checkout;
			for (const side of ["c1", "c2"]) {
				yield* GitFixture.git(dir, ["checkout", "-q", "-b", side, "origin/main"]);
				yield* world.write("beta/idea.md", NOTE(`\n\n${side}`));
				yield* GitFixture.git(dir, ["add", "-A"]);
				yield* GitFixture.git(dir, ["commit", "-q", "-m", side]);
			}
			yield* GitFixture.git(dir, ["merge", "c1"]).pipe(Effect.ignore);
			assert.include(
				yield* GitFixture.git(dir, ["ls-files", "--unmerged"]),
				"beta/idea.md",
				"control: the index is unmerged",
			);
			const result = yield* rebuild(github, job, entry);
			assert.strictEqual(result._tag, "Pushed", JSON.stringify(result));
			const files = yield* GitFixture.git(world.remote.path, ["ls-tree", "-r", "--name-only", entry.branch]);
			assert.include(files, "alpha/idea.md");
			const beta = yield* GitFixture.git(world.remote.path, ["show", `${entry.branch}:beta/idea.md`]);
			assert.notInclude(beta, "c1", "neither side of the checkout's conflict is carried");
			assert.notInclude(beta, "c2", "neither side of the checkout's conflict is carried");
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("a rebuild reads nothing of the checkout's work tree: no diff, status or ls-files runs in it", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			yield* upstreamAdds(world, MOVE);
			const job = yield* jobFor(world);
			yield* world.write("alpha/unsaved.md", NOTE("\n\nUnsaved."));
			const readers = new Set(["diff", "status", "ls-files"]);
			const inDir = (spawns: ReadonlyArray<GitSpawn>) =>
				spawns
					.filter((spawn) => !spawn.child && spawn.cwd === job.dir)
					.map((spawn) => subcommandOf(spawn.argv))
					.filter((name): name is string => name !== undefined && readers.has(name));
			// Control: submit's own collection of the edits does run them in the checkout.
			const [, control] = yield* GitFixture.recordSpawns(collectEdits(job.checkout, job.set));
			assert.isAbove(inDir(control).length, 0, "control: collecting the edits reads the work tree");
			const [result, spawns] = yield* GitFixture.recordSpawns(rebuild(github, job, entry));
			assert.strictEqual(result._tag, "Pushed", JSON.stringify(result));
			assert.deepStrictEqual(inDir(spawns), []);
		}).pipe(Effect.provide(github.layer));
	});
});
