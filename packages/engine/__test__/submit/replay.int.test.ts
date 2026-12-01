// withReplayTree carries a writable checkout's edits into a temporary worktree at origin/<followed branch>. The checkout
// is another repository's content, so the armed test gives it post-checkout and post-applypatch hooks and an fsmonitor
// that write markers outside it, with a control that shows git does run them when the untrusted mode is not on.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { assert, layer } from "@effect/vitest";
import { Git } from "@effected/git";
import type { LocalRemote } from "@effected/git/testing";
import { GitFixture } from "@effected/git/testing";
import { Effect, Exit, Fiber, FileSystem, Latch, Layer, Option, Path } from "effect";
import type { CheckoutEntry } from "../../src/config/set.js";
import type { CheckoutEdits } from "../../src/submit/index.js";
import { withReplayTree } from "../../src/submit/index.js";

const TestLayer = Layer.mergeAll(Git.layer, GitFixture.layer).pipe(Layer.provideMerge(NodeServices.layer));

const SEED = {
	"alpha/a.md": "one\ntwo\nthree\n",
	"alpha/index.md": "idx\n",
	"alpha/log.md": "log\n",
	"beta/b.md": "b\n",
};

const entryFor = (repo: string, over: Partial<CheckoutEntry> = {}): CheckoutEntry =>
	({
		name: "kb",
		repo: "o/kb",
		path: repo,
		real: repo,
		kind: "clone",
		access: "read-write",
		state: "present",
		declaredIn: "project",
		purpose: Option.none(),
		contribute: Option.some({}),
		repoRaw: "o/kb",
		url: Option.none(),
		branch: Option.none(),
		managed: true,
		bundles: Option.none(),
		layout: Option.none(),
		startHere: Option.none(),
		...over,
	}) as CheckoutEntry;

/** Every file under the checkout outside `.git`, plus its index, by content hash. */
const snapshot = (repo: string): Record<string, string> => {
	const out: Record<string, string> = {};
	const walk = (rel: string): void => {
		for (const entry of readdirSync(join(repo, rel), { withFileTypes: true })) {
			const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
			if (child === ".git") continue;
			if (entry.isDirectory()) walk(child);
			else
				out[child] = createHash("sha256")
					.update(readFileSync(join(repo, child)))
					.digest("hex");
		}
	};
	walk("");
	out[".git/index"] = createHash("sha256")
		.update(readFileSync(join(repo, ".git", "index")))
		.digest("hex");
	return out;
};

/** A bare remote seeded with SEED, cloned into `<dir>/checkout`. */
const makeCheckout = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "okfit-replay-" }));
	const remote: LocalRemote = yield* GitFixture.makeRemote(dir, SEED);
	const repo = path.join(dir, "checkout");
	yield* GitFixture.git(dir, ["clone", "-q", remote.url, repo]);
	const write = (rel: string, text: string) => Effect.sync(() => writeFileSync(join(repo, rel), text));
	const head = yield* GitFixture.git(repo, ["rev-parse", "HEAD"]).pipe(Effect.map((out) => out.trim()));
	const editsOf = (paths: ReadonlyArray<string>): CheckoutEdits => ({ head, paths, bundles: ["alpha"] });
	const worktrees = GitFixture.git(repo, ["worktree", "list", "--porcelain"]).pipe(
		Effect.map((out) => out.split("\n").filter((line) => line.startsWith("worktree "))),
	);
	const branches = GitFixture.git(repo, ["branch", "--list", "okf/*"]).pipe(Effect.map((out) => out.trim()));
	return { dir, repo, remote, write, head, editsOf, worktrees, branches, entry: entryFor(repo) };
});

const read = (tree: string, rel: string): string => readFileSync(join(tree, rel), "utf8");

layer(TestLayer)("withReplayTree", (it) => {
	it.effect("replays edits made at an old pin onto a main that moved in other files", () =>
		Effect.gen(function* () {
			const { repo, remote, write, editsOf, worktrees, branches, entry } = yield* makeCheckout;
			const moved = yield* remote.push({ "beta/b.md": "b2\n" }, "move main");
			yield* write("alpha/a.md", "one\ntwo\nthree\nfour\n");
			yield* write("alpha/x.md", "x\n");
			// Generated, and one written after the edits were read: neither is carried.
			yield* write("alpha/index.md", "regenerated\n");
			yield* write("alpha/[x].md", "late\n");
			const before = snapshot(repo);
			const seen = yield* withReplayTree(entry, editsOf(["alpha/a.md", "alpha/x.md"]), "okf/topic", (tree) =>
				Effect.gen(function* () {
					const parent = yield* GitFixture.git(tree, ["rev-parse", "HEAD"]);
					const branch = yield* GitFixture.git(tree, ["symbolic-ref", "--short", "HEAD"]);
					return {
						tree,
						parent: parent.trim(),
						branch: branch.trim(),
						a: read(tree, "alpha/a.md"),
						x: read(tree, "alpha/x.md"),
						b: read(tree, "beta/b.md"),
						index: read(tree, "alpha/index.md"),
						late: existsSync(join(tree, "alpha/[x].md")),
						inside: !join(tree, "/").startsWith(join(repo, "/")),
					};
				}),
			);
			assert.strictEqual(seen.parent, moved);
			assert.strictEqual(seen.branch, "okf/topic");
			assert.strictEqual(seen.a, "one\ntwo\nthree\nfour\n");
			assert.strictEqual(seen.x, "x\n");
			assert.strictEqual(seen.b, "b2\n");
			assert.strictEqual(seen.index, "idx\n", "a generated file is never carried");
			assert.isFalse(seen.late, "a path the edits do not name is not carried");
			assert.isTrue(seen.inside, "the worktree lives outside the checkout");
			assert.isFalse(existsSync(seen.tree), "the worktree directory is removed");
			assert.deepStrictEqual(snapshot(repo), before);
			assert.deepStrictEqual(yield* worktrees, [`worktree ${repo}`]);
			assert.strictEqual(yield* branches, "", "the local branch is removed with the worktree");
		}),
	);

	it.effect("follows the checkout's declared branch rather than the remote's default", () =>
		Effect.gen(function* () {
			const { remote, write, editsOf, entry } = yield* makeCheckout;
			const release = yield* remote.push({ "beta/b.md": "release\n" }, "release", { branch: "release" });
			yield* write("alpha/x.md", "x\n");
			const seen = yield* withReplayTree(
				{ ...entry, branch: Option.some("release") },
				editsOf(["alpha/x.md"]),
				"okf/topic",
				(tree) => GitFixture.git(tree, ["rev-parse", "HEAD"]),
			);
			assert.strictEqual(seen.trim(), release);
		}),
	);

	it.effect("an edit to a line main also changed is ReplayConflict naming that path, and leaves nothing", () =>
		Effect.gen(function* () {
			const { repo, remote, write, editsOf, worktrees, branches, entry } = yield* makeCheckout;
			yield* remote.push({ "alpha/a.md": "one\nTWO upstream\nthree\n" }, "edit line two");
			yield* write("alpha/a.md", "one\nTWO here\nthree\n");
			const before = snapshot(repo);
			let ran = false;
			const error = yield* Effect.flip(
				withReplayTree(entry, editsOf(["alpha/a.md"]), "okf/topic", () =>
					Effect.sync(() => {
						ran = true;
					}),
				),
			);
			assert.strictEqual(error._tag, "ReplayConflict");
			if (error._tag === "ReplayConflict") {
				assert.deepStrictEqual(error.paths, ["alpha/a.md"]);
				assert.strictEqual(error.checkout, repo);
			}
			assert.isFalse(ran, "use never runs on a conflicted tree");
			assert.deepStrictEqual(snapshot(repo), before, "the checkout is byte-identical");
			assert.deepStrictEqual(yield* worktrees, [`worktree ${repo}`]);
			assert.strictEqual(yield* branches, "");
		}),
	);

	it.effect("a HEAD that moved since the edits were read is ReplayConflict with no paths, before any worktree", () =>
		Effect.gen(function* () {
			const { repo, write, editsOf, worktrees, entry } = yield* makeCheckout;
			yield* write("alpha/x.md", "x\n");
			const edits = editsOf(["alpha/x.md"]);
			yield* GitFixture.git(repo, ["commit", "-q", "--allow-empty", "-m", "moved"]);
			const error = yield* Effect.flip(withReplayTree(entry, edits, "okf/topic", () => Effect.void));
			assert.strictEqual(error._tag, "ReplayConflict");
			if (error._tag === "ReplayConflict") {
				assert.deepStrictEqual(error.paths, []);
				assert.match(error.message, /HEAD/);
			}
			assert.deepStrictEqual(yield* worktrees, [`worktree ${repo}`]);
		}),
	);

	it.effect("refuses an untracked repository inside the checkout, which would travel as a gitlink", () =>
		Effect.gen(function* () {
			const { repo, editsOf, worktrees, entry } = yield* makeCheckout;
			yield* GitFixture.git(repo, ["init", "-q", "alpha/nested"]);
			writeFileSync(join(repo, "alpha/nested/n.md"), "n\n");
			yield* GitFixture.git(join(repo, "alpha/nested"), ["add", "-A"]);
			yield* GitFixture.git(join(repo, "alpha/nested"), ["commit", "-q", "-m", "n"]);
			const error = yield* Effect.flip(
				withReplayTree(entry, editsOf(["alpha/nested/"]), "okf/topic", () => Effect.void),
			);
			assert.strictEqual(error._tag, "MountGitError");
			assert.include(error.message, "alpha/nested");
			assert.deepStrictEqual(yield* worktrees, [`worktree ${repo}`]);
		}),
	);

	it.effect("refuses a branch name git would not take, before any git runs", () =>
		Effect.gen(function* () {
			const { repo, write, editsOf, worktrees, entry } = yield* makeCheckout;
			yield* write("alpha/x.md", "x\n");
			for (const bad of ["okf/a..b", "-okf", "okf/x:refs/heads/main"]) {
				const error = yield* Effect.flip(withReplayTree(entry, editsOf(["alpha/x.md"]), bad, () => Effect.void));
				assert.strictEqual(error._tag, "MountGitError");
				if (error._tag === "MountGitError") assert.strictEqual(error.operation, "validate");
			}
			assert.deepStrictEqual(yield* worktrees, [`worktree ${repo}`]);
		}),
	);

	it.effect("a failure inside use still removes the worktree and its branch", () =>
		Effect.gen(function* () {
			const { repo, write, editsOf, worktrees, branches, entry } = yield* makeCheckout;
			yield* write("alpha/x.md", "x\n");
			let seen = "";
			const exit = yield* Effect.exit(
				withReplayTree(entry, editsOf(["alpha/x.md"]), "okf/topic", (tree) => {
					seen = tree;
					return Effect.fail("boom" as const);
				}),
			);
			assert.isTrue(Exit.isFailure(exit));
			assert.notStrictEqual(seen, "");
			assert.isFalse(existsSync(seen));
			assert.deepStrictEqual(yield* worktrees, [`worktree ${repo}`]);
			assert.strictEqual(yield* branches, "");
		}),
	);

	it.effect("an interruption inside use still removes the worktree and its branch", () =>
		Effect.gen(function* () {
			const { repo, write, editsOf, worktrees, branches, entry } = yield* makeCheckout;
			yield* write("alpha/x.md", "x\n");
			const latch = yield* Latch.make();
			let seen = "";
			const fiber = yield* withReplayTree(entry, editsOf(["alpha/x.md"]), "okf/topic", (tree) =>
				Effect.gen(function* () {
					seen = tree;
					assert.isTrue(existsSync(join(tree, "alpha/x.md")), "the tree holds the edit while use runs");
					yield* latch.open;
					return yield* Effect.never;
				}),
			).pipe(Effect.forkChild);
			yield* latch.await;
			const exit = yield* Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)));
			assert.isTrue(Exit.hasInterrupts(exit));
			assert.isFalse(existsSync(seen));
			assert.deepStrictEqual(yield* worktrees, [`worktree ${repo}`]);
			assert.strictEqual(yield* branches, "");
		}),
	);

	it.effect("armed: the checkout's hooks and fsmonitor do not run through a full replay", () =>
		Effect.gen(function* () {
			const git = yield* Git;
			const { dir, repo, write, editsOf, entry } = yield* makeCheckout;
			const script = (file: string, marker: string) => {
				writeFileSync(file, `#!/bin/sh\nprintf ran >> '${marker}'\n`);
				chmodSync(file, 0o755);
			};
			const arm = (tag: string) => {
				const marks = {
					postCheckout: join(dir, `${tag}-post-checkout.marker`),
					postApplypatch: join(dir, `${tag}-post-applypatch.marker`),
					fsmonitor: join(dir, `${tag}-fsmonitor.marker`),
				};
				script(join(repo, ".git/hooks/post-checkout"), marks.postCheckout);
				script(join(repo, ".git/hooks/post-applypatch"), marks.postApplypatch);
				script(join(dir, `${tag}-fsmonitor.sh`), marks.fsmonitor);
				return marks;
			};
			yield* write("alpha/x.md", "x\n");
			// The control: the same steps without the untrusted mode do run each program, so the markers CAN be written.
			const control = arm("control");
			yield* GitFixture.git(repo, ["config", "core.fsmonitor", join(dir, "control-fsmonitor.sh")]);
			yield* git.workingChanges(repo, { relative: true });
			const probe = join(dir, "probe");
			yield* GitFixture.git(repo, ["worktree", "add", "-q", "--detach", probe, "HEAD"]);
			writeFileSync(join(probe, "probe.md"), "probe\n");
			yield* GitFixture.git(probe, ["add", "probe.md"]);
			yield* GitFixture.git(probe, ["commit", "-q", "-m", "probe"]);
			const mbox = join(dir, "probe.patch");
			yield* GitFixture.git(probe, ["format-patch", "-1", "HEAD", "--stdout"]).pipe(
				Effect.map((text) => writeFileSync(mbox, text)),
			);
			yield* GitFixture.git(probe, ["reset", "-q", "--hard", "HEAD~1"]);
			yield* GitFixture.git(probe, ["am", "-q", mbox]);
			yield* GitFixture.git(repo, ["worktree", "remove", "--force", probe]);
			assert.isTrue(existsSync(control.postCheckout), "control: git runs post-checkout");
			assert.isTrue(existsSync(control.postApplypatch), "control: git runs post-applypatch");
			assert.isTrue(existsSync(control.fsmonitor), "control: git runs the fsmonitor program");

			const marks = arm("armed");
			yield* GitFixture.git(repo, ["config", "core.fsmonitor", join(dir, "armed-fsmonitor.sh")]);
			const x = yield* withReplayTree(entry, editsOf(["alpha/x.md"]), "okf/topic", (tree) =>
				Effect.sync(() => read(tree, "alpha/x.md")),
			);
			assert.strictEqual(x, "x\n", "the replay ran to the end");
			assert.isFalse(existsSync(marks.postCheckout), "post-checkout ran");
			assert.isFalse(existsSync(marks.postApplypatch), "post-applypatch ran");
			assert.isFalse(existsSync(marks.fsmonitor), "the fsmonitor program ran");
		}),
	);

	it.effect("armed: a merge driver the checkout's own config defines is refused before any apply", () =>
		Effect.gen(function* () {
			const git = yield* Git;
			const { dir, repo, remote, write, head, editsOf, worktrees, entry } = yield* makeCheckout;
			const driver = (tag: string) => {
				const marker = join(dir, `${tag}-merge-driver.marker`);
				const file = join(dir, `${tag}-merge-driver.sh`);
				writeFileSync(file, `#!/bin/sh\nprintf ran >> '${marker}'\nexit 0\n`);
				chmodSync(file, 0o755);
				return { marker, command: `${file} %O %A %B` };
			};
			yield* remote.push(
				{ ".gitattributes": "alpha/a.md merge=evil\n", "alpha/a.md": "one\nTWO upstream\nthree\n" },
				"select the driver and edit line two",
			);
			yield* write("alpha/a.md", "one\nTWO here\nthree\n");
			// The control: the kit's three-way apply, untrusted mode and all, runs the driver the checkout defines.
			const control = driver("control");
			yield* GitFixture.git(repo, ["config", "merge.evil.driver", control.command]);
			yield* GitFixture.git(repo, ["fetch", "-q", "origin"]);
			const probe = join(dir, "probe");
			yield* GitFixture.git(repo, ["worktree", "add", "-q", "--detach", probe, "origin/main"]);
			const patch = yield* Git.withRunOptions(git.workTreePatch(repo, head), { untrusted: true });
			yield* Effect.exit(Git.withRunOptions(git.apply(probe, patch, { threeWay: true }), { untrusted: true }));
			yield* GitFixture.git(repo, ["worktree", "remove", "--force", probe]);
			assert.isTrue(existsSync(control.marker), "control: a three-way apply runs the checkout's merge driver");

			const armed = driver("armed");
			yield* GitFixture.git(repo, ["config", "merge.evil.driver", armed.command]);
			let ran = false;
			const error = yield* Effect.flip(
				withReplayTree(entry, editsOf(["alpha/a.md"]), "okf/topic", () =>
					Effect.sync(() => {
						ran = true;
					}),
				),
			);
			assert.strictEqual(error._tag, "MountGitError");
			if (error._tag === "MountGitError") {
				assert.strictEqual(error.operation, "merge-driver");
				assert.include(error.message, "merge.evil.driver");
			}
			assert.isFalse(ran);
			assert.isFalse(existsSync(armed.marker), "the merge driver ran");
			assert.deepStrictEqual(yield* worktrees, [`worktree ${repo}`]);
		}),
	);
});
