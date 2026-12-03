// The force push is aimed only at a branch that is okfit's own by name (a namespaced pattern) and by shape (one commit on
// history the followed branch already holds). Grafts and replace refs of the checkout must not change either answer.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, layer } from "@effect/vitest";
import { GitFixture } from "@effected/git/testing";
import { PullRequestInfo } from "@effected/github";
import { Effect, Option } from "effect";
import { submitCheckouts } from "../../src/submit/index.js";
import {
	POLICY,
	forgeCommitGraph,
	jobFor,
	okfitMessage,
	plantReplacement,
	pushOnBranch,
	rebuild,
	submittedEntry,
} from "../utils/settleWorld.js";
import { NOTE, fakeGitHub, makeWorld, optionsFor, submitPlatform, upstreamAdds } from "../utils/submitWorld.js";

const MOVE = { "alpha/index.md": "# changed upstream\n" };

/** Points the entry, and the fake pull request, at `sha` as the pushed commit. */
const pointAt = (github: ReturnType<typeof fakeGitHub>, entry: Parameters<typeof rebuild>[2], sha: string) => {
	const pull = github.pulls.pulls.get(1);
	if (pull !== undefined) pull.info = PullRequestInfo.make({ ...pull.info, headSha: sha });
	return { ...entry, pushedCommit: Option.some(sha) };
};

layer(submitPlatform)("rebuildEntry, the branch's name and shape", (it) => {
	for (const [pattern, topic] of [
		["{topic}", "release"],
		["rel{topic}", "ease"],
	] as const) {
		it.effect(`pattern ${pattern} has no namespace: a record for \`release\` is refused, release untouched`, () => {
			const github = fakeGitHub();
			return Effect.gen(function* () {
				const world = yield* makeWorld();
				const entry = yield* submittedEntry(world, github);
				// `release` is one commit on main: it passes every other check of a lease push.
				const release = yield* world.remote.push({ "alpha/release.md": NOTE("\n\nRelease.") }, "release", {
					branch: "release",
				});
				const pull = github.pulls.pulls.get(1);
				if (pull !== undefined) pull.info = PullRequestInfo.make({ ...pull.info, head: "release", headSha: release });
				const hostile = { ...entry, topic, branch: "release", pushedCommit: Option.some(release) };
				yield* upstreamAdds(world, MOVE);
				const job = { ...(yield* jobFor(world)), policy: { ...POLICY, branchPattern: pattern } };
				const error = yield* Effect.flip(rebuild(github, job, hostile));
				assert.strictEqual(error._tag, "MountGitError");
				assert.include(error.message, "no namespace");
				assert.strictEqual(yield* world.remote.head("release"), release);
			}).pipe(Effect.provide(github.layer));
		});
	}

	it.effect("a namespaced branch holding two commits beyond the followed branch is Foreign, not pushed", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			const tip = yield* pushOnBranch(
				world,
				entry.branch,
				{ "alpha/theirs.md": NOTE("\n\nTheirs.") },
				okfitMessage("fix-a"),
			);
			const recorded = pointAt(github, entry, tip);
			yield* upstreamAdds(world, MOVE);
			const result = yield* rebuild(github, yield* jobFor(world), recorded);
			assert.deepStrictEqual(result, { _tag: "Foreign", head: tip });
			assert.strictEqual(yield* world.remote.head(entry.branch), tip);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("a namespaced branch whose tip is a merge commit is Foreign, not pushed", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			yield* upstreamAdds(world, MOVE);
			// A merge of two commits main already holds, so it is exactly one commit beyond main by count alone.
			const other = join(world.dir, "merger");
			yield* GitFixture.git(world.dir, ["clone", "-q", world.remote.path, other]);
			const tip = (yield* GitFixture.git(other, ["rev-parse", "origin/main"])).trim();
			const root = (yield* GitFixture.git(other, ["rev-parse", "origin/main~1"])).trim();
			const merge = (yield* GitFixture.git(other, [
				"commit-tree",
				`${tip}^{tree}`,
				"-p",
				tip,
				"-p",
				root,
				"-m",
				"merge",
				"-m",
				"Okfit-Topic: fix-a",
			])).trim();
			yield* GitFixture.git(other, ["push", "-q", "-f", "origin", `${merge}:refs/heads/${entry.branch}`]);
			const recorded = pointAt(github, entry, merge);
			const result = yield* rebuild(github, yield* jobFor(world), recorded);
			assert.deepStrictEqual(result, { _tag: "Foreign", head: merge });
			assert.strictEqual(yield* world.remote.head(entry.branch), merge);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect(
		"a graft in the checkout cannot make a longer branch look like one commit (control: plain git believes it)",
		() => {
			const github = fakeGitHub();
			return Effect.gen(function* () {
				const world = yield* makeWorld();
				const entry = yield* submittedEntry(world, github);
				const tip = yield* pushOnBranch(
					world,
					entry.branch,
					{ "alpha/theirs.md": NOTE("\n\nTheirs.") },
					okfitMessage("fix-a"),
				);
				const recorded = pointAt(github, entry, tip);
				yield* upstreamAdds(world, MOVE);
				const job = yield* jobFor(world);
				const main = (yield* GitFixture.git(world.checkout, ["rev-parse", "refs/remotes/origin/main"])).trim();
				yield* GitFixture.git(world.checkout, [
					"fetch",
					"-q",
					world.remote.path,
					`+refs/heads/${entry.branch}:refs/probe/tip`,
				]);
				writeFileSync(join(world.checkout, ".git", "info", "grafts"), `${tip} ${main}\n`);
				const believed = yield* GitFixture.git(world.checkout, ["rev-list", "--count", `${main}..${tip}`]);
				assert.strictEqual(believed.trim(), "1", "control: plain git reads the graft");
				const result = yield* rebuild(github, job, recorded);
				assert.deepStrictEqual(result, { _tag: "Foreign", head: tip });
				assert.strictEqual(yield* world.remote.head(entry.branch), tip);
			}).pipe(Effect.provide(github.layer));
		},
	);

	it.effect("a forged commit-graph cannot hide a merge tip's second parent (control: plain git believes it)", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			yield* upstreamAdds(world, MOVE);
			const other = join(world.dir, "merger");
			yield* GitFixture.git(world.dir, ["clone", "-q", world.remote.path, other]);
			const tip = (yield* GitFixture.git(other, ["rev-parse", "origin/main"])).trim();
			const root = (yield* GitFixture.git(other, ["rev-parse", "origin/main~1"])).trim();
			const merge = (yield* GitFixture.git(other, [
				"commit-tree",
				`${tip}^{tree}`,
				"-p",
				tip,
				"-p",
				root,
				"-m",
				"merge",
				"-m",
				"Okfit-Topic: fix-a",
			])).trim();
			yield* GitFixture.git(other, ["push", "-q", "-f", "origin", `${merge}:refs/heads/${entry.branch}`]);
			const recorded = pointAt(github, entry, merge);
			const job = yield* jobFor(world);
			yield* GitFixture.git(world.checkout, [
				"fetch",
				"-q",
				world.remote.path,
				`+refs/heads/${entry.branch}:refs/probe/merge`,
			]);
			yield* forgeCommitGraph(world, merge);
			const hidden = yield* Effect.exit(GitFixture.git(world.checkout, ["rev-parse", "--verify", `${merge}^2`]));
			assert.isTrue(hidden._tag === "Failure", "control: plain git reads the forged graph and finds no second parent");
			const result = yield* rebuild(github, job, recorded);
			assert.deepStrictEqual(result, { _tag: "Foreign", head: merge });
			assert.strictEqual(yield* world.remote.head(entry.branch), merge);
		}).pipe(Effect.provide(github.layer));
	});

	for (const [label, paragraphs, expected] of [
		["carries the trailer (control)", ["Edit for fix-a", "Okfit-Topic: fix-a"], "Pushed"],
		["has no Okfit-Topic trailer", ["Edit for fix-a"], "Foreign"],
		["names another topic in its trailer", ["Edit for fix-a", "Okfit-Topic: other"], "Foreign"],
		[
			"has the text only in its body, not the trailer block",
			["Edit for fix-a", "Okfit-Topic: fix-a", "More body."],
			"Foreign",
		],
		["has the text inside a longer trailer line", ["Edit for fix-a", "Okfit-Topic: fix-a-2"], "Foreign"],
	] as const) {
		it.effect(`a namespaced single-commit branch whose commit ${label}: ${expected}`, () => {
			const github = fakeGitHub();
			return Effect.gen(function* () {
				const world = yield* makeWorld();
				const entry = yield* submittedEntry(world, github);
				const other = join(world.dir, "rewriter");
				yield* GitFixture.git(world.dir, ["clone", "-q", world.remote.path, other]);
				const original = entry.pushedCommit._tag === "Some" ? entry.pushedCommit.value : "";
				const message = paragraphs.flatMap((paragraph) => ["-m", paragraph]);
				const sha = (yield* GitFixture.git(other, [
					"commit-tree",
					`${original}^{tree}`,
					"-p",
					`${original}^`,
					...message,
				])).trim();
				yield* GitFixture.git(other, ["push", "-q", "-f", "origin", `${sha}:refs/heads/${entry.branch}`]);
				const recorded = pointAt(github, entry, sha);
				yield* upstreamAdds(world, MOVE);
				const result = yield* rebuild(github, yield* jobFor(world), recorded);
				assert.strictEqual(result._tag, expected, JSON.stringify(result));
				if (expected === "Foreign") assert.strictEqual(yield* world.remote.head(entry.branch), sha, "not pushed");
			}).pipe(Effect.provide(github.layer));
		});
	}

	it.effect("a replace ref for the followed branch's tip adds nothing to a rebuilt tree (control: git does)", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			yield* upstreamAdds(world, MOVE);
			const job = yield* jobFor(world);
			yield* plantReplacement(world, job.base);
			const control = join(world.dir, "control-tree");
			yield* GitFixture.git(world.checkout, ["worktree", "add", "-q", "--detach", control, job.base]);
			assert.include(yield* GitFixture.git(control, ["ls-files"]), "NOTES.txt", "control: git applied the replace ref");
			yield* GitFixture.git(world.checkout, ["worktree", "remove", "--force", control]);
			const result = yield* rebuild(github, job, entry);
			assert.strictEqual(result._tag, "Pushed", JSON.stringify(result));
			const files = yield* GitFixture.git(world.remote.path, ["ls-tree", "-r", "--name-only", entry.branch]);
			assert.notInclude(files, "NOTES.txt", "the rebuilt tree holds the planted file");
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("a replace ref for the followed branch's tip adds nothing to a submitted tree (control: git does)", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const main = yield* world.remote.head("main");
			yield* plantReplacement(world, main);
			const control = join(world.dir, "control-tree");
			yield* GitFixture.git(world.checkout, ["worktree", "add", "-q", "--detach", control, main]);
			assert.include(yield* GitFixture.git(control, ["ls-files"]), "NOTES.txt", "control: git applied the replace ref");
			yield* GitFixture.git(world.checkout, ["worktree", "remove", "--force", control]);
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			const outcomes = yield* submitCheckouts(yield* world.set, optionsFor("fix-b"));
			assert.strictEqual(outcomes[0]?._tag, "Submitted", JSON.stringify(outcomes));
			const submitted = yield* GitFixture.git(world.remote.path, ["ls-tree", "-r", "--name-only", "okf/fix-b"]);
			assert.notInclude(submitted, "NOTES.txt", "the submitted tree holds the planted file");
		}).pipe(Effect.provide(github.layer));
	});
});
