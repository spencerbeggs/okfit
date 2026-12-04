/**
 * @module-tag int
 */

// The git behaviours the mount code relies on, pinned against real git (Task 1 of slice 2). Each
// assertion IS the finding: it records what git actually does, whatever the plan assumed. Every test
// runs real git in a temp directory outside the repository, under `gitEnv` (no host config, fixed
// identity, no prompts, no network). Needs git >= 2.32 (GIT_CONFIG_GLOBAL).

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { withDir } from "../utils/git.js";
import type { Remote } from "../utils/remotes.js";
import { gitOut, gitRun, gitRunAsync, makeRemote, networkEnv } from "../utils/remotes.js";

const TIMEOUT = 30_000;

const SEED = {
	"root.md": "root\n",
	"a/f.md": "a\n",
	"b/f.md": "b\n",
	"c/f.md": "c\n",
};

const ls = (dir: string): ReadonlyArray<string> =>
	readdirSync(dir)
		.filter((name) => name !== ".git")
		.sort();

/** A superproject with one commit and `sub` added from `remote`, committed. */
const superWithSub = (dir: string, remote: Remote, extra: ReadonlyArray<string> = []): string => {
	const root = join(dir, "super");
	gitOut(dir, ["init", "-q", root]);
	writeFileSync(join(root, "README.md"), "super\n");
	gitOut(root, ["add", "-A"]);
	gitOut(root, ["commit", "-q", "-m", "init"]);
	gitOut(root, ["submodule", "add", "-q", ...extra, remote.url, "sub"]);
	gitOut(root, ["commit", "-q", "-m", "add sub"]);
	return root;
};

describe("git behaviour the mounts rely on", () => {
	it.effect(
		"the fixture clones and reads a file back",
		() =>
			withDir("okfit-git-", (dir) =>
				Effect.gen(function* () {
					const remote = yield* makeRemote(dir, SEED);
					const work = join(dir, "work");
					gitOut(dir, ["clone", "-q", remote.url, work]);
					assert.strictEqual(readFileSync(join(work, "a/f.md"), "utf8"), "a\n");
					assert.strictEqual(gitOut(work, ["rev-parse", "HEAD"]), remote.seedHead);
					const next = yield* remote.push({ "a/g.md": "g\n" }, "second");
					assert.notStrictEqual(next, remote.seedHead);
					assert.strictEqual(gitOut(work, ["ls-remote", "origin", "main"]).split("\t")[0], next);
				}),
			),
		TIMEOUT,
	);

	it.effect(
		"cone sparse-checkout run in a submodule keeps a, b and root files, and survives submodule update --init",
		() =>
			withDir("okfit-git-", (dir) =>
				Effect.gen(function* () {
					const remote = yield* makeRemote(dir, SEED);
					const root = superWithSub(dir, remote);
					const sub = join(root, "sub");
					assert.deepStrictEqual(ls(sub), ["a", "b", "c", "root.md"]);
					const set = gitRun(sub, ["sparse-checkout", "set", "a", "b"]);
					assert.strictEqual(set.status, 0);
					assert.deepStrictEqual(ls(sub), ["a", "b", "root.md"]);
					assert.strictEqual(gitOut(sub, ["config", "core.sparseCheckoutCone"]), "true");
					assert.deepStrictEqual(gitOut(sub, ["sparse-checkout", "list"]).split("\n"), ["a", "b"]);
					// The selection lives in the submodule's git dir under the superproject.
					assert.strictEqual(
						readFileSync(join(root, ".git/modules/sub/info/sparse-checkout"), "utf8"),
						"/*\n!/*/\n/a/\n/b/\n",
					);
					const update = gitRun(root, ["submodule", "update", "--init"]);
					assert.strictEqual(update.status, 0);
					assert.deepStrictEqual(ls(sub), ["a", "b", "root.md"]);
					// A new remote commit that touches c/ never materializes c/ after the next update.
					const next = yield* remote.push({ "c/new.md": "n\n", "a/new.md": "n\n" }, "more");
					gitOut(sub, ["fetch", "-q"]);
					gitOut(sub, ["merge", "-q", "--ff-only", "origin/main"]);
					assert.strictEqual(gitOut(sub, ["rev-parse", "HEAD"]), next);
					assert.deepStrictEqual(ls(sub), ["a", "b", "root.md"]);
					assert.isTrue(existsSync(join(sub, "a/new.md")));
				}),
			),
		TIMEOUT,
	);

	it.effect(
		"a fresh clone of the superproject checks out EVERYTHING: submodule update --init does not restore the selection",
		() =>
			withDir("okfit-git-", (dir) =>
				Effect.gen(function* () {
					const remote = yield* makeRemote(dir, SEED);
					const root = superWithSub(dir, remote);
					gitOut(join(root, "sub"), ["sparse-checkout", "set", "a", "b"]);
					const fresh = join(dir, "fresh");
					gitOut(dir, ["clone", "-q", root, fresh]);
					const update = gitRun(fresh, ["submodule", "update", "--init"]);
					assert.strictEqual(update.status, 0);
					assert.deepStrictEqual(ls(join(fresh, "sub")), ["a", "b", "c", "root.md"]);
					const list = gitRun(join(fresh, "sub"), ["sparse-checkout", "list"]);
					assert.strictEqual(list.status, 128);
					assert.include(list.stderr, "this worktree is not sparse");
					// Applying the selection afterwards narrows it again.
					gitOut(join(fresh, "sub"), ["sparse-checkout", "set", "a", "b"]);
					assert.deepStrictEqual(ls(join(fresh, "sub")), ["a", "b", "root.md"]);
				}),
			),
		TIMEOUT,
	);

	it.effect(
		"a clone takes the selection through clone --no-checkout, sparse-checkout set, checkout",
		() =>
			withDir("okfit-git-", (dir) =>
				Effect.gen(function* () {
					const remote = yield* makeRemote(dir, SEED);
					const work = join(dir, "work");
					const cloned = gitRun(dir, ["clone", "-q", "--no-checkout", "--depth", "1", remote.url, work]);
					assert.strictEqual(cloned.status, 0);
					assert.deepStrictEqual(ls(work), []);
					assert.strictEqual(gitRun(work, ["sparse-checkout", "set", "a", "b"]).status, 0);
					assert.strictEqual(gitRun(work, ["checkout", "-q", "main"]).status, 0);
					assert.deepStrictEqual(ls(work), ["a", "b", "root.md"]);
					assert.strictEqual(gitOut(work, ["rev-parse", "--is-shallow-repository"]), "true");
					assert.strictEqual(gitOut(work, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");
					assert.strictEqual(gitOut(work, ["status", "--porcelain"]), "");
				}),
			),
		TIMEOUT,
	);

	it.effect(
		"a sparse-checkout set that would drop a directory with edits succeeds, warns and keeps the edited file",
		() =>
			withDir("okfit-git-", (dir) =>
				Effect.gen(function* () {
					const remote = yield* makeRemote(dir, SEED);
					const root = superWithSub(dir, remote);
					const sub = join(root, "sub");
					gitOut(sub, ["sparse-checkout", "set", "a", "b"]);

					// Tracked edit in a/: set b only. Git does not refuse; it leaves the file and says so.
					writeFileSync(join(sub, "a/f.md"), "edited\n");
					const tracked = gitRun(sub, ["sparse-checkout", "set", "b"]);
					assert.strictEqual(tracked.status, 0);
					assert.include(
						tracked.stderr,
						"The following paths are not up to date and were left despite sparse patterns",
					);
					assert.include(tracked.stderr, "a/f.md");
					assert.include(tracked.stderr, "git sparse-checkout reapply");
					assert.strictEqual(readFileSync(join(sub, "a/f.md"), "utf8"), "edited\n");
					assert.strictEqual(gitOut(sub, ["status", "--porcelain"]), " M a/f.md");
					assert.deepStrictEqual(gitOut(sub, ["sparse-checkout", "list"]).split("\n"), ["b"]);
				}),
			),
		TIMEOUT,
	);

	it.effect(
		"the untracked-file warning names the directory and the exit stays 0",
		() =>
			withDir("okfit-git-", (dir) =>
				Effect.gen(function* () {
					const remote = yield* makeRemote(dir, SEED);
					const root = superWithSub(dir, remote);
					const sub = join(root, "sub");
					writeFileSync(join(sub, "c/untracked.md"), "u\n");
					const result = gitRun(sub, ["sparse-checkout", "set", "a", "b"]);
					assert.strictEqual(result.status, 0);
					assert.include(
						result.stderr,
						"directory 'c/' contains untracked files, but is not in the sparse-checkout cone",
					);
					assert.deepStrictEqual(readdirSync(join(sub, "c")), ["untracked.md"]);
				}),
			),
		TIMEOUT,
	);

	it.effect(
		"clones and submodules carry no hooks from the remote, and pull --ff-only runs none unless the checkout has its own",
		() =>
			withDir("okfit-git-", (dir) =>
				Effect.gen(function* () {
					const remote = yield* makeRemote(dir, SEED);
					const bareHooks = join(dir, "remote.git/hooks");
					const marker = join(dir, "marker");
					const hook = `#!/bin/sh\necho ran >> ${marker}\n`;
					for (const name of ["post-merge", "post-checkout", "post-rewrite"]) {
						writeFileSync(join(bareHooks, name), hook, { mode: 0o755 });
					}
					// A tracked "hook" in the repository is only data.
					yield* remote.push({ ".githooks/post-merge": hook }, "tracked hook file");

					const work = join(dir, "work");
					gitOut(dir, ["clone", "-q", remote.url, work]);
					const own = (d: string) => readdirSync(join(d, ".git/hooks")).filter((n) => !n.endsWith(".sample"));
					assert.deepStrictEqual(own(work), []);

					const root = superWithSub(dir, remote);
					assert.deepStrictEqual(
						readdirSync(join(root, ".git/modules/sub/hooks")).filter((n) => !n.endsWith(".sample")),
						[],
					);

					yield* remote.push({ "a/g.md": "g\n" }, "second");
					const pulled = gitRun(work, ["pull", "--ff-only", "-q"]);
					assert.strictEqual(pulled.status, 0);
					const subPulled = gitRun(join(root, "sub"), ["pull", "--ff-only", "-q"]);
					assert.strictEqual(subPulled.status, 0);
					assert.isFalse(existsSync(marker));

					// Control: a hook of the checkout's own does run on a fast-forward ...
					writeFileSync(join(work, ".git/hooks/post-merge"), hook, { mode: 0o755 });
					yield* remote.push({ "a/h.md": "h\n" }, "third");
					assert.strictEqual(gitRun(work, ["pull", "--ff-only", "-q"]).status, 0);
					assert.isTrue(existsSync(marker));
					// ... and core.hooksPath=/dev/null switches it off.
					const before = readFileSync(marker, "utf8");
					yield* remote.push({ "a/i.md": "i\n" }, "fourth");
					assert.strictEqual(gitRun(work, ["-c", "core.hooksPath=/dev/null", "pull", "--ff-only", "-q"]).status, 0);
					assert.strictEqual(readFileSync(marker, "utf8"), before);
				}),
			),
		TIMEOUT,
	);

	it.effect(
		"a depth-1 submodule fast-forwards with a plain fetch and merge --ff-only, staying shallow; fetch --depth 1 does not",
		() =>
			withDir("okfit-git-", (dir) =>
				Effect.gen(function* () {
					const remote = yield* makeRemote(dir, SEED);
					const root = superWithSub(dir, remote, ["--depth", "1"]);
					const sub = join(root, "sub");
					assert.strictEqual(gitOut(sub, ["rev-parse", "--is-shallow-repository"]), "true");
					assert.strictEqual(gitOut(sub, ["rev-list", "--count", "HEAD"]), "1");
					assert.strictEqual(gitOut(sub, ["rev-parse", "--abbrev-ref", "origin/main"]), "origin/main");

					yield* remote.push({ "a/g.md": "g\n" }, "second");
					const third = yield* remote.push({ "a/h.md": "h\n" }, "third");
					gitOut(sub, ["fetch", "-q"]);
					assert.strictEqual(gitOut(sub, ["rev-list", "--left-right", "--count", "HEAD...origin/main"]), "0\t2");
					const merged = gitRun(sub, ["merge", "--ff-only", "origin/main"]);
					assert.strictEqual(merged.status, 0);
					assert.strictEqual(gitOut(sub, ["rev-parse", "HEAD"]), third);
					assert.strictEqual(gitOut(sub, ["rev-parse", "--is-shallow-repository"]), "true");
					assert.strictEqual(gitOut(sub, ["rev-list", "--count", "HEAD"]), "3");

					// pull --ff-only is the same one step.
					const fourth = yield* remote.push({ "a/i.md": "i\n" }, "fourth");
					assert.strictEqual(gitRun(sub, ["pull", "--ff-only", "-q"]).status, 0);
					assert.strictEqual(gitOut(sub, ["rev-parse", "HEAD"]), fourth);
					assert.strictEqual(gitOut(sub, ["rev-parse", "--is-shallow-repository"]), "true");

					// Re-shallowing with --depth 1 rewrites the shallow boundary: the new tip is unrelated.
					yield* remote.push({ "a/j.md": "j\n" }, "fifth");
					yield* remote.push({ "a/k.md": "k\n" }, "sixth");
					gitOut(sub, ["fetch", "-q", "--depth", "1", "origin"]);
					const refused = gitRun(sub, ["merge", "--ff-only", "origin/main"]);
					assert.strictEqual(refused.status, 128);
					assert.include(refused.stderr, "refusing to merge unrelated histories");
				}),
			),
		TIMEOUT,
	);

	it.effect(
		"a depth-1 clone fast-forwards with pull --ff-only and stays shallow",
		() =>
			withDir("okfit-git-", (dir) =>
				Effect.gen(function* () {
					const remote = yield* makeRemote(dir, SEED);
					const work = join(dir, "work");
					gitOut(dir, ["clone", "-q", "--depth", "1", remote.url, work]);
					const next = yield* remote.push({ "a/g.md": "g\n" }, "second");
					const pulled = gitRun(work, ["pull", "--ff-only", "-q"]);
					assert.strictEqual(pulled.status, 0);
					assert.strictEqual(gitOut(work, ["rev-parse", "HEAD"]), next);
					assert.strictEqual(gitOut(work, ["rev-parse", "--is-shallow-repository"]), "true");
				}),
			),
		TIMEOUT,
	);

	it.effect(
		"submodule update --init on a submodule ahead of its pin detaches HEAD back to the pin and leaves the branch",
		() =>
			withDir("okfit-git-", (dir) =>
				Effect.gen(function* () {
					const remote = yield* makeRemote(dir, SEED);
					const root = superWithSub(dir, remote);
					const sub = join(root, "sub");
					const pin = gitOut(root, ["rev-parse", "HEAD:sub"]);
					writeFileSync(join(sub, "a/local.md"), "local\n");
					gitOut(sub, ["add", "-A"]);
					gitOut(sub, ["commit", "-q", "-m", "local"]);
					const local = gitOut(sub, ["rev-parse", "HEAD"]);
					assert.notStrictEqual(local, pin);
					assert.strictEqual(gitOut(sub, ["rev-list", "--left-right", "--count", "HEAD...origin/main"]), "1\t0");

					const update = gitRun(root, ["submodule", "update", "--init"]);
					assert.strictEqual(update.status, 0);
					assert.include(update.stdout, `Submodule path 'sub': checked out '${pin}'`);
					assert.strictEqual(gitOut(sub, ["rev-parse", "HEAD"]), pin);
					assert.strictEqual(gitOut(sub, ["rev-parse", "--abbrev-ref", "HEAD"]), "HEAD");
					assert.strictEqual(gitOut(sub, ["rev-parse", "main"]), local);
					assert.isFalse(existsSync(join(sub, "a/local.md")));
				}),
			),
		TIMEOUT,
	);

	it.effect(
		"submodule update --init keeps an edit when the commit does not move, and fails without touching it when it must move over it",
		() =>
			withDir("okfit-git-", (dir) =>
				Effect.gen(function* () {
					const remote = yield* makeRemote(dir, SEED);
					const root = superWithSub(dir, remote);
					const sub = join(root, "sub");
					// Same commit, dirty tree: update is a no-op for the files.
					writeFileSync(join(sub, "root.md"), "edited\n");
					const same = gitRun(root, ["submodule", "update", "--init"]);
					assert.strictEqual(same.status, 0);
					assert.strictEqual(readFileSync(join(sub, "root.md"), "utf8"), "edited\n");

					// The superproject pin moves to a commit that rewrites the edited file: the checkout is refused.
					gitOut(sub, ["checkout", "--", "root.md"]);
					yield* remote.push({ "root.md": "new root\n" }, "root changes");
					gitOut(sub, ["fetch", "-q"]);
					gitOut(sub, ["checkout", "-q", "origin/main"]);
					gitOut(root, ["add", "sub"]);
					gitOut(root, ["commit", "-q", "-m", "bump sub"]);
					gitOut(sub, ["checkout", "-q", "--detach", remote.seedHead]);
					writeFileSync(join(sub, "root.md"), "edited\n");
					const refused = gitRun(root, ["submodule", "update", "--init"]);
					assert.strictEqual(refused.status, 1);
					assert.include(refused.stderr, "Your local changes to the following files would be overwritten by checkout");
					assert.include(refused.stderr, "root.md");
					assert.include(refused.stderr, "Unable to checkout");
					assert.strictEqual(readFileSync(join(sub, "root.md"), "utf8"), "edited\n");
					assert.strictEqual(gitOut(sub, ["rev-parse", "HEAD"]), remote.seedHead);
				}),
			),
		TIMEOUT,
	);

	it.effect(
		"the superproject shows a moved submodule HEAD as ' M sub' and ignore-submodules=dirty tells commit drift from a dirty tree",
		() =>
			withDir("okfit-git-", (dir) =>
				Effect.gen(function* () {
					const remote = yield* makeRemote(dir, SEED);
					const root = superWithSub(dir, remote);
					const sub = join(root, "sub");
					const pin = gitOut(root, ["rev-parse", "HEAD:sub"]);
					assert.strictEqual(gitOut(root, ["status", "--porcelain"]), "");

					// Untracked content only: ' M sub' as well, but not commit drift.
					writeFileSync(join(sub, "untracked.md"), "u\n");
					assert.strictEqual(gitOut(root, ["status", "--porcelain"]), " M sub");
					assert.strictEqual(gitOut(root, ["status", "--porcelain", "--ignore-submodules=dirty"]), "");
					assert.strictEqual(gitOut(root, ["submodule", "status"]), ` ${pin} sub (heads/main)`);

					// The checkout's HEAD moves: commit drift.
					const next = yield* remote.push({ "a/g.md": "g\n" }, "second");
					gitOut(sub, ["pull", "-q", "--ff-only"]);
					assert.strictEqual(gitOut(sub, ["rev-parse", "HEAD"]), next);
					assert.strictEqual(gitOut(root, ["status", "--porcelain", "--ignore-submodules=dirty"]), " M sub");
					assert.strictEqual(gitOut(root, ["submodule", "status"]), `+${next} sub (heads/main)`);
					assert.strictEqual(gitOut(root, ["rev-parse", "HEAD:sub"]), pin);
					assert.include(gitOut(root, ["diff", "--submodule=short", "sub"]), `+Subproject commit ${next}`);

					// Staging the gitlink is what update does: the index then differs from HEAD.
					gitOut(root, ["add", "sub"]);
					assert.strictEqual(gitOut(root, ["status", "--porcelain", "--ignore-submodules=dirty"]), "M  sub");
					assert.strictEqual(gitOut(root, ["ls-files", "-s", "sub"]), `160000 ${next} 0\tsub`);
				}),
			),
		TIMEOUT,
	);

	it.effect(
		"update --init moving to a commit that does not touch the edited file succeeds and keeps the edit",
		() =>
			withDir("okfit-git-", (dir) =>
				Effect.gen(function* () {
					const remote = yield* makeRemote(dir, SEED);
					const root = superWithSub(dir, remote);
					const sub = join(root, "sub");
					const next = yield* remote.push({ "a/g.md": "g\n" }, "touches a/ only");
					gitOut(sub, ["fetch", "-q"]);
					gitOut(sub, ["checkout", "-q", next]);
					gitOut(root, ["add", "sub"]);
					gitOut(root, ["commit", "-q", "-m", "bump sub"]);
					gitOut(sub, ["checkout", "-q", "--detach", remote.seedHead]);
					writeFileSync(join(sub, "root.md"), "edited\n");
					const moved = gitRun(root, ["submodule", "update", "--init"]);
					assert.strictEqual(moved.status, 0);
					assert.strictEqual(gitOut(sub, ["rev-parse", "HEAD"]), next);
					assert.strictEqual(readFileSync(join(sub, "root.md"), "utf8"), "edited\n");
					assert.strictEqual(gitOut(sub, ["status", "--porcelain"]), " M root.md");
				}),
			),
		TIMEOUT,
	);

	it.effect(
		"a fresh clone of the superproject lists the submodule with a '-' prefix until it is initialised",
		() =>
			withDir("okfit-git-", (dir) =>
				Effect.gen(function* () {
					const remote = yield* makeRemote(dir, SEED);
					const root = superWithSub(dir, remote);
					const pin = gitOut(root, ["rev-parse", "HEAD:sub"]);
					const fresh = join(dir, "fresh");
					gitOut(dir, ["clone", "-q", root, fresh]);
					assert.strictEqual(gitOut(fresh, ["submodule", "status"]), `-${pin} sub`);
					assert.deepStrictEqual(readdirSync(join(fresh, "sub")), []);
					gitOut(fresh, ["submodule", "update", "--init", "-q"]);
					assert.strictEqual(gitOut(fresh, ["submodule", "status"]), ` ${pin} sub (heads/main)`);
				}),
			),
		TIMEOUT,
	);

	describe("the remote fixture", () => {
		it.effect(
			"holds several remotes in one directory, pushes to named branches, deletes files and reports tips",
			() =>
				withDir("okfit-git-", (dir) =>
					Effect.gen(function* () {
						const one = yield* makeRemote(dir, SEED);
						const two = yield* makeRemote(dir, { "x.md": "x\n" }, { name: "second" });
						assert.notStrictEqual(one.url, two.url);
						assert.strictEqual(yield* one.head(), one.seedHead);
						assert.strictEqual(yield* two.head(), two.seedHead);

						const dev = yield* one.push({ "a/dev.md": "d\n" }, "on dev", { branch: "dev" });
						assert.strictEqual(yield* one.head("dev"), dev);
						assert.strictEqual(yield* one.head(), one.seedHead);
						const work = join(dir, "work");
						gitOut(dir, ["clone", "-q", "--branch", "dev", one.url, work]);
						assert.isTrue(existsSync(join(work, "a/dev.md")));

						const removed = yield* one.push({}, "drop c", { remove: ["c/f.md"] });
						assert.strictEqual(yield* one.head(), removed);
						assert.strictEqual(
							gitOut(dir, ["--git-dir", join(dir, "remote.git"), "ls-tree", "-r", "--name-only", "main"]).includes(
								"c/f.md",
							),
							false,
						);
					}),
				),
			TIMEOUT,
		);

		it.effect(
			"a push that changes nothing fails with a message naming the branch",
			() =>
				withDir("okfit-git-", (dir) =>
					Effect.gen(function* () {
						const remote = yield* makeRemote(dir, SEED);
						const error = yield* Effect.flip(remote.push({ "root.md": "root\n" }, "same"));
						assert.include(error.message, "changes nothing on branch main");
					}),
				),
			TIMEOUT,
		);
	});

	describe("a remote that refuses", () => {
		it.effect(
			"a nonexistent file:// repository: exit 128, 'does not appear to be a git repository', for clone, fetch and ls-remote",
			() =>
				withDir("okfit-git-", (dir) =>
					Effect.gen(function* () {
						const missing = `file://${join(dir, "nope.git")}`;
						const clone = gitRun(dir, ["clone", missing, "x"]);
						assert.strictEqual(clone.status, 128);
						assert.include(clone.stderr, "does not appear to be a git repository");
						assert.include(clone.stderr, "Could not read from remote repository");
						assert.isFalse(existsSync(join(dir, "x")));
						const remote = yield* makeRemote(dir, SEED);
						const work = join(dir, "work");
						gitOut(dir, ["clone", "-q", remote.url, work]);
						gitOut(work, ["remote", "set-url", "origin", missing]);
						const fetch = gitRun(work, ["fetch"]);
						assert.strictEqual(fetch.status, 128);
						assert.include(fetch.stderr, "does not appear to be a git repository");
						assert.strictEqual(gitRun(dir, ["ls-remote", missing]).status, 128);
					}),
				),
			TIMEOUT,
		);

		it.effect(
			"an unreachable http(s) host: exit 128, 'unable to access ... Failed to connect'",
			() =>
				withDir("okfit-git-", (dir) =>
					Effect.sync(() => {
						for (const url of ["https://127.0.0.1:1/x.git", "http://127.0.0.1:1/x.git"]) {
							const result = gitRun(dir, ["ls-remote", url], { env: networkEnv, timeout: 15_000 });
							assert.strictEqual(result.status, 128);
							assert.include(result.stderr, `unable to access '${url}/'`);
							assert.include(result.stderr, "Failed to connect to 127.0.0.1 port 1");
						}
					}),
				),
			TIMEOUT,
		);

		it.effect(
			"an unreachable ssh host: exit 128, ssh's own 'Connection refused' then the shared 'correct access rights' text",
			() =>
				withDir("okfit-git-", (dir) =>
					Effect.promise(async () => {
						// A port that was just free and is closed again.
						const probe = createTcpServer();
						await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
						const address = probe.address();
						const port = typeof address === "object" && address !== null ? address.port : 0;
						await new Promise<void>((resolve) => probe.close(() => resolve()));
						const result = await gitRunAsync(dir, ["ls-remote", `ssh://git@127.0.0.1:${port}/x/y.git`], {
							env: networkEnv,
							timeout: 15_000,
						});
						assert.strictEqual(result.status, 128);
						assert.include(result.stderr, `ssh: connect to host 127.0.0.1 port ${port}: Connection refused`);
						assert.include(result.stderr, "Could not read from remote repository");
						assert.include(result.stderr, "Please make sure you have the correct access rights");
					}),
				),
			TIMEOUT,
		);

		it.effect(
			"a server that demands credentials, with GIT_TERMINAL_PROMPT=0: exit 128, 'could not read Username ... terminal prompts disabled'",
			() =>
				withDir("okfit-git-", (dir) =>
					Effect.promise(async () => {
						const server = createServer((_request, response) => {
							response.writeHead(401, { "WWW-Authenticate": 'Basic realm="x"' });
							response.end();
						});
						await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
						try {
							const address = server.address();
							const port = typeof address === "object" && address !== null ? address.port : 0;
							const url = `http://127.0.0.1:${port}/private.git`;
							const result = await gitRunAsync(dir, ["ls-remote", url], { env: networkEnv });
							assert.strictEqual(result.status, 128);
							assert.include(result.stderr, `could not read Username for 'http://127.0.0.1:${port}'`);
							assert.include(result.stderr, "terminal prompts disabled");
						} finally {
							server.closeAllConnections();
							await new Promise<void>((resolve) => server.close(() => resolve()));
						}
					}),
				),
			TIMEOUT,
		);
	});
});
