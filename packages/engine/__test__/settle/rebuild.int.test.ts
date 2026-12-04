/**
 * @module-tag int
 */

// rebuildEntry replays an in-flight change onto a moved base and pushes it over okfit's own branch under a lease.
// Every result leaves the remote exactly as described, and no temporary worktree or okfit-submit/ ref behind.
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, layer, it as plain } from "@effect/vitest";
import { GitFixture } from "@effected/git/testing";
import { PullRequest, PullRequestInfo } from "@effected/github";
import { Effect, Layer } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { verifyTree } from "../../src/submit/index.js";
import type { SettleWorld } from "../utils/settleWorld.js";
import { jobFor, leftovers, pushOnBranch, rebuild, submittedEntry } from "../utils/settleWorld.js";
import { NOTE, fakeGitHub, makeWorld, submitPlatform, upstreamAdds } from "../utils/submitWorld.js";

const clean = (world: SettleWorld) =>
	Effect.gen(function* () {
		assert.deepStrictEqual(yield* leftovers(world), { extraWorktrees: 0, refs: "", tracking: "" });
	});

const log = (world: SettleWorld, ref: string, format: string) =>
	GitFixture.git(world.remote.path, ["log", "-1", `--format=${format}`, ref]);

layer(submitPlatform)("rebuildEntry", (it) => {
	it.effect("origin moved in index.md only: one commit on the new base, the same message, auto-merge again", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			const message = yield* log(world, entry.branch, "%B");
			yield* upstreamAdds(world, { "alpha/index.md": "# changed upstream\n" });
			const job = yield* jobFor(world);
			const result = yield* rebuild(github, job, entry);
			assert.strictEqual(result._tag, "Pushed", JSON.stringify(result));
			const branch = yield* world.remote.head(entry.branch);
			const main = yield* world.remote.head("main");
			if (result._tag === "Pushed") {
				assert.strictEqual(result.pushedCommit, branch);
				assert.isTrue(result.autoMerge, "the auto-merge request was made");
			}
			assert.notStrictEqual(branch, entry.pushedCommit._tag === "Some" ? entry.pushedCommit.value : "");
			assert.strictEqual((yield* GitFixture.git(world.remote.path, ["rev-parse", `${branch}~1`])).trim(), main);
			assert.strictEqual(
				(yield* GitFixture.git(world.remote.path, ["rev-list", "--count", `${main}..${branch}`])).trim(),
				"1",
			);
			assert.strictEqual(yield* log(world, branch, "%B"), message);
			assert.deepStrictEqual(github.pulls.autoMerge, [
				{ number: 1, method: "squash" },
				{ number: 1, method: "squash" },
			]);
			// The tree is what sync gives the new base plus the entry's edit.
			const reference = join(world.dir, "reference");
			yield* GitFixture.git(world.dir, ["clone", "-q", world.remote.url, reference]);
			yield* GitFixture.git(reference, ["checkout", "-q", main]);
			// verifyTree refuses a repository with a local origin.
			yield* GitFixture.git(reference, ["remote", "remove", "origin"]);
			writeFileSync(join(reference, "alpha/idea.md"), NOTE("\n\nMore."));
			yield* verifyTree(reference, ["alpha"]);
			yield* GitFixture.git(reference, ["add", "-A"]);
			const expected = (yield* GitFixture.git(reference, ["write-tree"])).trim();
			assert.strictEqual(
				(yield* GitFixture.git(world.remote.path, ["rev-parse", `${branch}^{tree}`])).trim(),
				expected,
			);
			yield* clean(world);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("origin changed the same concept file: Conflict naming it, nothing pushed", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			const before = yield* world.remote.head(entry.branch);
			yield* upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nOther.") });
			const result = yield* rebuild(github, yield* jobFor(world), entry);
			assert.deepStrictEqual(result, { _tag: "Conflict", paths: ["alpha/idea.md"] });
			assert.strictEqual(yield* world.remote.head(entry.branch), before);
			yield* clean(world);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("a clean replay that validate rejects on the new base: Invalid, nothing pushed", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			const before = yield* world.remote.head(entry.branch);
			yield* upstreamAdds(world, {
				"alpha/okfit.toml": '[bundle]\npath = "."\nprofile = "none"\n[lint]\nbroken_links = "error"\n',
				"alpha/other.md": NOTE("\n\nSee [missing](./missing.md)."),
			});
			const result = yield* rebuild(github, yield* jobFor(world), entry);
			assert.strictEqual(result._tag, "Invalid", JSON.stringify(result));
			if (result._tag === "Invalid")
				assert.deepStrictEqual(
					result.verdict.blocking.map((b) => b.bundle),
					["alpha"],
				);
			assert.strictEqual(yield* world.remote.head(entry.branch), before);
			yield* clean(world);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("the branch holds a commit okfit did not push: Foreign, nothing pushed", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			const theirs = yield* pushOnBranch(world, entry.branch, { "alpha/theirs.md": NOTE("\n\nTheirs.") });
			const result = yield* rebuild(github, yield* jobFor(world), entry);
			assert.deepStrictEqual(result, { _tag: "Foreign", head: theirs });
			assert.strictEqual(yield* world.remote.head(entry.branch), theirs);
			yield* clean(world);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("the re-read sees a merge queue entry: InQueue, nothing pushed", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			const before = yield* world.remote.head(entry.branch);
			const pull = github.pulls.pulls.get(1);
			if (pull !== undefined) pull.standing = { queue: "QUEUED" };
			yield* upstreamAdds(world, { "alpha/index.md": "# changed upstream\n" });
			const result = yield* rebuild(github, yield* jobFor(world), entry);
			assert.deepStrictEqual(result, { _tag: "InQueue" });
			assert.strictEqual(yield* world.remote.head(entry.branch), before);
			yield* clean(world);
		}).pipe(Effect.provide(github.layer));
	});

	for (const [label, change] of [
		["closed", { state: "closed" as const }],
		["merged", { merged: true }],
	] as const) {
		it.effect(`the re-read sees the pull request ${label}: NotOpen, nothing pushed`, () => {
			const github = fakeGitHub();
			return Effect.gen(function* () {
				const world = yield* makeWorld();
				const entry = yield* submittedEntry(world, github);
				const before = yield* world.remote.head(entry.branch);
				const pull = github.pulls.pulls.get(1);
				if (pull !== undefined) pull.info = PullRequestInfo.make({ ...pull.info, ...change });
				yield* upstreamAdds(world, { "alpha/index.md": "# changed upstream\n" });
				const result = yield* rebuild(github, yield* jobFor(world), entry);
				assert.deepStrictEqual(result, { _tag: "NotOpen" });
				assert.strictEqual(yield* world.remote.head(entry.branch), before);
				yield* clean(world);
			}).pipe(Effect.provide(github.layer));
		});
	}

	it.effect("the remote moved after the lease was fetched: the push is refused, the newer commit stays", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			yield* upstreamAdds(world, { "alpha/index.md": "# changed upstream\n" });
			const job = yield* jobFor(world);
			// The pull request is re-read between the lease fetch and the push: a person pushes right there.
			const raced: { moved: string } = { moved: "" };
			const context = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();
			const real = yield* Effect.service(PullRequest).pipe(Effect.provide(github.pulls.layer));
			const pulls = Layer.succeed(PullRequest)({
				...real,
				get: (number) =>
					Effect.gen(function* () {
						raced.moved = yield* Effect.provideContext(
							pushOnBranch(world, entry.branch, { "alpha/theirs.md": NOTE("\n\nTheirs.") }),
							context,
						).pipe(Effect.orDie);
						return yield* real.get(number);
					}),
			});
			const result = yield* rebuild(github, job, entry, { pulls });
			assert.notStrictEqual(raced.moved, "", "the race ran");
			assert.deepStrictEqual(result, { _tag: "Foreign", head: raced.moved });
			assert.strictEqual(yield* world.remote.head(entry.branch), raced.moved);
			yield* clean(world);
		}).pipe(Effect.provide(github.layer));
	});
});

plain.live("signing required and the program sleeps past the timeout: SigningUnavailable, nothing pushed", () => {
	const github = fakeGitHub();
	return Effect.gen(function* () {
		const world = yield* makeWorld();
		const entry = yield* submittedEntry(world, github);
		const before = yield* world.remote.head(entry.branch);
		yield* upstreamAdds(world, { "alpha/index.md": "# changed upstream\n" });
		const sleeper = join(world.dir, "sleep-gpg.sh");
		writeFileSync(sleeper, "#!/bin/sh\nexec sleep 30\n");
		chmodSync(sleeper, 0o755);
		const config = {
			"user.signingkey": "K",
			"gpg.format": "openpgp",
			"gpg.program": sleeper,
			"gpg.openpgp.program": sleeper,
		};
		const job = yield* jobFor(world, { sign: true, config });
		const result = yield* rebuild(github, job, entry, { signTimeoutMillis: 400 });
		assert.deepStrictEqual(result, { _tag: "SigningUnavailable" });
		assert.strictEqual(yield* world.remote.head(entry.branch), before);
		yield* clean(world);
	}).pipe(Effect.provide(github.layer), Effect.provide(submitPlatform));
});
