// What the plumbing refuses to do to a checkout it did not make: ignored files, an operation in progress, a checkout
// wired to another remote, and the programs a checkout's own config or hooks could run. Every closed vector has a
// control (raw git, same marker) proving the marker appears without the protection; the vectors the kit's untrusted
// mode does not yet close on a write are pinned as KNOWN LIMITS and will fail when it is adopted.

import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { assert, layer, it as plainIt } from "@effect/vitest";
import type { MountGitError, MountOutcome, MountState } from "@okfit/engine";
import { MountPlumbing } from "@okfit/engine";
import { Effect, FileSystem, Option } from "effect";
import type { World } from "../utils/mounts.js";
import {
	PlumbingLive,
	cloneSpec,
	fingerprint,
	makeWorld,
	recordingPlumbing,
	submoduleSpec,
	treeBytes,
	writeMarkerScript,
} from "../utils/mounts.js";
import { gitOut, gitRun, makeRemote } from "../utils/remotes.js";

type RepoState = Extract<MountState, { _tag: "Repository" }>;
const repo = (state: MountState): RepoState => {
	if (state._tag !== "Repository") throw new Error(`expected a Repository, got ${state._tag}`);
	return state;
};
const reasonOf = (outcome: MountOutcome): string | undefined => Option.getOrUndefined(outcome.reason);
const detailOf = (outcome: MountOutcome): string => Option.getOrElse(outcome.detail, () => "");
const some = <A>(a: A) => Option.some(a);
const files = (root: string) => Object.keys(treeBytes(root)).sort();

/** Asserts a call left the checkout exactly as it was. */
const untouched = (root: string, run: Effect.Effect<MountOutcome, MountGitError, MountPlumbing>) =>
	Effect.gen(function* () {
		const before = fingerprint(root);
		const outcome = yield* run;
		assert.deepStrictEqual(fingerprint(root), before);
		return outcome;
	});

const addExcludePattern = (checkout: string, pattern: string) => {
	const exclude = join(checkout, ".git", "info", "exclude");
	mkdirSync(join(checkout, ".git", "info"), { recursive: true });
	writeFileSync(exclude, `${pattern}\n`, { flag: "a" });
};

layer(PlumbingLive)("MountPlumbing: ignored files are never lost to a sparse change", (it) => {
	const ignoredClone = (w: World) =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const plumbing = yield* MountPlumbing;
			const spec = cloneSpec(w);
			yield* plumbing.mount(spec);
			addExcludePattern(spec.path, "*.log");
			yield* fs.writeFileString(join(spec.path, "c", "important.log"), "keep me\n");
			return { spec, plumbing, fs };
		});

	it.effect("dropping a directory that holds an ignored file is skipped, and git's own change would have lost it", () =>
		Effect.gen(function* () {
			const w = yield* makeWorld;
			const { spec, plumbing, fs } = yield* ignoredClone(w);
			assert.strictEqual(gitOut(spec.path, ["status", "--porcelain"]), "", "ignored, so not dirty");
			const out = yield* untouched(spec.path, plumbing.mount({ ...spec, sparse: some(["a"]) }));
			assert.strictEqual(out.action, "skipped");
			assert.strictEqual(reasonOf(out), "ignored-files");
			assert.include(detailOf(out), "1 ignored file(s)");
			assert.include(detailOf(out), "c/important.log");
			assert.strictEqual(yield* fs.readFileString(join(spec.path, "c", "important.log")), "keep me\n");
			assert.strictEqual(gitRun(spec.path, ["sparse-checkout", "list"]).status, 128, "sparse was not enabled");
			// The control: git itself, run directly, deletes it without a word.
			gitOut(spec.path, ["sparse-checkout", "set", "a"]);
			assert.isFalse(yield* fs.exists(join(spec.path, "c", "important.log")));
		}),
	);

	it.effect("names at most five paths and counts the rest", () =>
		Effect.gen(function* () {
			const w = yield* makeWorld;
			const { spec, plumbing, fs } = yield* ignoredClone(w);
			for (let index = 0; index < 6; index++)
				yield* fs.writeFileString(join(spec.path, "b", `x${String(index)}.log`), "x");
			const out = yield* plumbing.mount({ ...spec, sparse: some(["a"]) });
			assert.strictEqual(reasonOf(out), "ignored-files");
			assert.include(detailOf(out), "7 ignored file(s)");
			assert.include(detailOf(out), "and 2 more");
		}),
	);

	it.effect("an ignored file inside the kept directories, and a change that only adds, need no check", () =>
		Effect.gen(function* () {
			const w = yield* makeWorld;
			const { spec, plumbing, fs } = yield* ignoredClone(w);
			yield* fs.writeFileString(join(spec.path, "a", "mine.log"), "mine\n");
			yield* fs.writeFileString(join(spec.path, "root.log"), "root\n");
			yield* fs.remove(join(spec.path, "c", "important.log"));
			const first = yield* plumbing.mount({ ...spec, sparse: some(["a"]) });
			assert.strictEqual(first.action, "unchanged");
			assert.deepStrictEqual(files(spec.path), ["a/f.md", "a/mine.log", "root.log", "root.md"]);
			// Adding b drops nothing.
			yield* fs.writeFileString(join(spec.path, "a", "more.log"), "m\n");
			const added = yield* plumbing.mount({ ...spec, sparse: some(["a", "b"]) });
			assert.strictEqual(added.action, "unchanged");
			assert.deepStrictEqual(Option.isNone(added.reason), true);
			assert.isTrue(files(spec.path).includes("a/more.log"));
			assert.isTrue(files(spec.path).includes("b/f.md"));
		}),
	);

	it.effect("a submodule is guarded the same way", () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = submoduleSpec(w, { sparse: some(["a", "c"]) });
			yield* plumbing.mount(spec);
			const gitDir = gitOut(spec.path, ["rev-parse", "--absolute-git-dir"]);
			mkdirSync(join(gitDir, "info"), { recursive: true });
			writeFileSync(join(gitDir, "info", "exclude"), "*.log\n", { flag: "a" });
			yield* fs.writeFileString(join(spec.path, "c", "important.log"), "keep me\n");
			const out = yield* untouched(spec.path, plumbing.mount({ ...spec, sparse: some(["a"]) }));
			assert.strictEqual(reasonOf(out), "ignored-files");
		}),
	);
});

layer(PlumbingLive)("MountPlumbing: an operation in progress", (it) => {
	const stateFiles: ReadonlyArray<readonly [string, string, boolean]> = [
		["MERGE_HEAD", "merge", false],
		["rebase-merge", "rebase", true],
		["rebase-apply", "rebase", true],
		["CHERRY_PICK_HEAD", "cherry-pick", false],
		["REVERT_HEAD", "revert", false],
		["BISECT_LOG", "bisect", false],
	];

	it.effect("each marker stops update and mount of a clone, and inspect reports it", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w);
			yield* plumbing.mount(spec);
			yield* w.remote.push({ "a/new.md": "n\n" }, "more");
			const head = gitOut(spec.path, ["rev-parse", "HEAD"]);
			for (const [name, operation, directory] of stateFiles) {
				const target = join(spec.path, ".git", name);
				if (directory) mkdirSync(target);
				else writeFileSync(target, `${head}\n`);
				assert.deepStrictEqual(repo(yield* plumbing.inspect(spec, { fetch: false })).operation, some(operation), name);
				for (const run of [plumbing.update(spec), plumbing.mount(spec)]) {
					const out = yield* untouched(spec.path, run);
					assert.strictEqual(out.action, "skipped", name);
					assert.strictEqual(reasonOf(out), "in-progress", name);
					assert.strictEqual(detailOf(out), operation, name);
				}
				rmPath(target);
			}
			assert.deepStrictEqual(repo(yield* plumbing.inspect(spec, { fetch: false })).operation, Option.none());
			assert.strictEqual((yield* plumbing.update(spec)).action, "fast-forwarded");
		}),
	);

	it.effect("a real rebase stopped on a conflict is left as it is", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w);
			yield* plumbing.mount(spec);
			writeFileSync(join(spec.path, "root.md"), "local\n");
			gitOut(spec.path, ["commit", "-q", "-am", "local"]);
			yield* w.remote.push({ "root.md": "remote\n" }, "remote");
			gitOut(spec.path, ["fetch", "-q"]);
			assert.notStrictEqual(gitRun(spec.path, ["rebase", "origin/main"]).status, 0, "the rebase must stop");
			const out = yield* untouched(spec.path, plumbing.update(spec));
			assert.strictEqual(reasonOf(out), "in-progress");
			assert.strictEqual(detailOf(out), "rebase");
		}),
	);

	it.effect("a submodule's git directory (under the superproject) is read, not assumed to be <path>/.git", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = submoduleSpec(w, { sparse: some(["a"]) });
			yield* plumbing.mount(spec);
			const gitDir = gitOut(spec.path, ["rev-parse", "--absolute-git-dir"]);
			assert.include(gitDir, join(".git", "modules"));
			writeFileSync(join(gitDir, "MERGE_HEAD"), `${gitOut(spec.path, ["rev-parse", "HEAD"])}\n`);
			yield* w.remote.push({ "a/new.md": "n\n" }, "more");
			const update = yield* untouched(spec.path, plumbing.update(spec));
			assert.strictEqual(reasonOf(update), "in-progress");
			const sparse = yield* untouched(spec.path, plumbing.mount({ ...spec, sparse: some(["b"]) }));
			assert.strictEqual(reasonOf(sparse), "in-progress");
			assert.deepStrictEqual(repo(sparse.state).operation, some("merge"));
		}),
	);
});

layer(PlumbingLive)("MountPlumbing: a checkout wired to another remote", (it) => {
	it.effect("a clone and a submodule repointed to a fork are skipped, and the fork's file never lands", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const fork = yield* makeRemote(w.dir, { "fork.md": "fork\n", "root.md": "root\n" }, { name: "fork" });
			for (const make of [cloneSpec, submoduleSpec]) {
				const spec = make(w, { path: join(w.superRoot, "vendor", make === cloneSpec ? "c" : "s") });
				yield* plumbing.mount(spec);
				gitOut(spec.path, ["remote", "set-url", "origin", fork.url]);
				yield* w.remote.push({ [`new-${spec.kind}.md`]: "n\n" }, `more ${spec.kind}`);
				const before = repo(yield* plumbing.inspect(spec, { fetch: false }));
				assert.deepStrictEqual(before.urlMismatch, some(fork.url));
				for (const run of [plumbing.update(spec), plumbing.mount(spec)]) {
					const out = yield* untouched(spec.path, run);
					assert.strictEqual(out.action, "skipped", spec.kind);
					assert.strictEqual(reasonOf(out), "url-mismatch", spec.kind);
				}
				const fetched = repo(yield* plumbing.inspect(spec, { fetch: true }));
				assert.strictEqual(fetched.behind, 0, "inspect did not fetch from the fork or the original");
				assert.isFalse(files(spec.path).includes("fork.md"));
			}
		}),
	);

	it.effect("no origin remote at all is a mismatch; a credential in the origin is redacted", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w);
			yield* plumbing.mount(spec);
			gitOut(spec.path, ["remote", "set-url", "origin", "https://alice:SECRETTOKEN@example.invalid/x/y.git"]);
			const credentialed = repo(yield* plumbing.inspect(spec, { fetch: false }));
			assert.deepStrictEqual(credentialed.urlMismatch, some("https://<redacted>@example.invalid/x/y.git"));
			gitOut(spec.path, ["remote", "remove", "origin"]);
			const none = yield* untouched(spec.path, plumbing.update(spec));
			assert.strictEqual(reasonOf(none), "url-mismatch");
			assert.deepStrictEqual(repo(none.state).urlMismatch, some(""));
		}),
	);

	it.effect("the same remote spelled another way (a trailing slash, a .git suffix) is not a mismatch", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w);
			yield* plumbing.mount(spec);
			gitOut(spec.path, ["remote", "set-url", "origin", `${w.remote.url}/`]);
			assert.deepStrictEqual(repo(yield* plumbing.inspect(spec, { fetch: false })).urlMismatch, Option.none());
		}),
	);
});

layer(PlumbingLive)("MountPlumbing: programs a checkout's own config or hooks name", (it) => {
	/** A checkout with one new remote commit waiting, so update and fetch have something to do. */
	const behindClone = (w: World) =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const spec = cloneSpec(w);
			yield* plumbing.mount(spec);
			yield* w.remote.push({ "a/new.md": "n\n" }, "more");
			return { plumbing, spec };
		});

	const ran = (marker: string) => existsSync(marker);

	it.effect("remote.origin.uploadpack: a control runs it; update and inspect({ fetch: true }) do not", () =>
		Effect.gen(function* () {
			const w = yield* makeWorld;
			const { plumbing, spec } = yield* behindClone(w);
			const marker = join(w.dir, "uploadpack.marker");
			const script = writeMarkerScript(join(w.dir, "uploadpack.sh"), marker, 'exec git upload-pack "$@"');
			gitOut(spec.path, ["config", "remote.origin.uploadpack", script]);
			gitOut(spec.path, ["fetch", "-q", "origin"]);
			assert.isTrue(ran(marker), "the control: a fetch of `origin` runs the configured upload-pack");
			rmPath(marker);
			yield* w.remote.push({ "a/new2.md": "n\n" }, "more again");
			assert.strictEqual(repo(yield* plumbing.inspect(spec, { fetch: true })).behind, 2);
			assert.isFalse(ran(marker), "inspect({ fetch: true }) names the URL, not the remote");
			assert.strictEqual((yield* plumbing.update(spec)).action, "fast-forwarded");
			assert.isFalse(ran(marker), "update neither");
		}),
	);

	it.effect("reference-transaction and post-merge hooks: controls run them; update does not", () =>
		Effect.gen(function* () {
			const w = yield* makeWorld;
			const { plumbing, spec } = yield* behindClone(w);
			const transaction = join(w.dir, "reference-transaction.marker");
			const merge = join(w.dir, "post-merge.marker");
			writeMarkerScript(join(spec.path, ".git", "hooks", "reference-transaction"), transaction);
			writeMarkerScript(join(spec.path, ".git", "hooks", "post-merge"), merge);
			// Controls, with raw git: the fetch updates a ref, the merge fires post-merge.
			gitOut(spec.path, ["fetch", "-q", "origin"]);
			assert.isTrue(ran(transaction), "control: reference-transaction runs on a fetch");
			gitOut(spec.path, ["merge", "-q", "--ff-only", "origin/main"]);
			assert.isTrue(ran(merge), "control: post-merge runs on a merge");
			rmPath(transaction);
			rmPath(merge);
			yield* plumbing.inspect(spec, { fetch: true });
			yield* w.remote.push({ "a/new2.md": "n\n" }, "more again");
			yield* plumbing.inspect(spec, { fetch: true });
			const out = yield* plumbing.update(spec);
			assert.strictEqual(out.action, "fast-forwarded");
			assert.isFalse(ran(transaction), "no reference-transaction hook ran");
			assert.isFalse(ran(merge), "no post-merge hook ran");
		}),
	);

	it.effect("core.fsmonitor: update and inspect({ fetch: true }) never run it", () =>
		Effect.gen(function* () {
			const w = yield* makeWorld;
			const { plumbing, spec } = yield* behindClone(w);
			const marker = join(w.dir, "fsmonitor.marker");
			gitOut(spec.path, ["config", "core.fsmonitor", writeMarkerScript(join(w.dir, "fsmonitor.sh"), marker)]);
			gitOut(spec.path, ["fetch", "-q", "origin"]);
			assert.isTrue(ran(marker), "control: raw git runs it");
			rmPath(marker);
			yield* plumbing.inspect(spec, { fetch: true });
			assert.strictEqual((yield* plumbing.update(spec)).action, "fast-forwarded");
			assert.isFalse(ran(marker));
		}),
	);

	it.effect("ext:: through remote.origin.url and through url.<base>.insteadOf is never reached", () =>
		Effect.gen(function* () {
			const w = yield* makeWorld;
			const { plumbing, spec } = yield* behindClone(w);
			const viaUrl = join(w.dir, "ext-url.marker");
			const viaRewrite = join(w.dir, "ext-rewrite.marker");
			const ALLOW = ["-c", "protocol.ext.allow=always"];

			gitOut(spec.path, ["remote", "set-url", "origin", `ext::sh -c touch% ${viaUrl}`]);
			gitRun(spec.path, [...ALLOW, "fetch", "-q", "origin"]);
			assert.isTrue(ran(viaUrl), "control: with ext allowed, git runs the URL as a command");
			for (const run of [plumbing.update(spec), plumbing.mount(spec)]) {
				assert.strictEqual(reasonOf(yield* untouched(spec.path, run)), "url-mismatch");
			}
			yield* plumbing.inspect(spec, { fetch: true });
			rmPath(viaUrl);
			assert.isFalse(ran(viaUrl));

			gitOut(spec.path, ["remote", "set-url", "origin", spec.url]);
			gitOut(spec.path, ["config", `url.ext::sh -c touch% ${viaRewrite}.insteadOf`, spec.url]);
			gitRun(spec.path, [...ALLOW, "fetch", "-q", "origin"]);
			assert.isTrue(ran(viaRewrite), "control: insteadOf rewrites the URL to the command");
			rmPath(viaRewrite);
			assert.strictEqual(reasonOf(yield* untouched(spec.path, plumbing.update(spec))), "url-mismatch");
			yield* plumbing.inspect(spec, { fetch: true });
			assert.isFalse(ran(viaRewrite));
		}),
	);

	// KNOWN LIMIT. The kit's untrusted mode covers reads only. A write in a checkout someone else populated still runs
	// the git proxy that checkout configured. When the kit's write-safe untrusted mode is adopted this test must be
	// inverted (assert the marker is absent).
	it.effect("KNOWN LIMIT: core.gitProxy configured in an existing checkout still runs on update", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const url = "git://127.0.0.1:1/x.git";
			const spec = cloneSpec(w, { url });
			gitOut(w.dir, ["clone", "-q", w.remote.url, spec.path]);
			gitOut(spec.path, ["remote", "set-url", "origin", url]);
			const marker = join(w.dir, "proxy.marker");
			gitOut(spec.path, ["config", "core.gitProxy", writeMarkerScript(join(w.dir, "proxy.sh"), marker, "exit 1")]);
			yield* Effect.exit(plumbing.update(spec));
			assert.isTrue(ran(marker), "the proxy ran: a known limit, see the service TSDoc");
		}),
	);

	// KNOWN LIMIT, as above, for a smudge filter named by an incoming .gitattributes.
	it.effect("KNOWN LIMIT: a smudge filter configured in an existing checkout still runs on a fast-forward", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w);
			yield* plumbing.mount(spec);
			const marker = join(w.dir, "smudge.marker");
			const script = writeMarkerScript(join(w.dir, "smudge.sh"), marker, "cat");
			gitOut(spec.path, ["config", "filter.x.smudge", script]);
			gitOut(spec.path, ["config", "filter.x.clean", "cat"]);
			yield* w.remote.push({ ".gitattributes": "new.txt filter=x\n", "new.txt": "n\n" }, "attributes");
			const out = yield* plumbing.update(spec);
			assert.strictEqual(out.action, "fast-forwarded");
			assert.isTrue(ran(marker), "the smudge filter ran: a known limit, see the service TSDoc");
		}),
	);
});

const rmPath = (target: string) => rmSync(target, { recursive: true, force: true });

layer(PlumbingLive)("MountPlumbing: a spec that is shaped wrongly", (it) => {
	it.effect("control characters in the path or superproject are refused before git runs", () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			for (const bad of ["a\nb", "a\u0085b", "a b", "a b", "a\u007fb", "a\u0001b"]) {
				const error = yield* Effect.flip(plumbing.mount(cloneSpec(w, { path: join(w.superRoot, bad) })));
				assert.strictEqual(error.operation, "validate", JSON.stringify(bad));
				const sup = yield* Effect.flip(plumbing.mount(cloneSpec(w, { superproject: join(w.dir, bad) })));
				assert.strictEqual(sup.operation, "validate", JSON.stringify(bad));
				assert.isFalse(yield* fs.exists(join(w.superRoot, bad)));
			}
		}),
	);

	it.effect("a directory called ..foo is inside the superproject; a path that climbs out is not", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w, { path: join(w.superRoot, "..foo") });
			const out = yield* plumbing.mount(spec);
			assert.strictEqual(out.action, "cloned");
			assert.include(gitOut(w.superRoot, ["status", "--porcelain", "--ignored"]), "!! ..foo/");
			const sub = yield* Effect.flip(plumbing.mount(submoduleSpec(w, { path: join(w.dir, "outside") })));
			assert.strictEqual(sub.operation, "validate");
		}),
	);

	it.effect("a stat failure other than not-found is an error, never a reason to clone", () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const locked = join(w.dir, "locked");
			mkdirSync(locked);
			chmodSync(locked, 0o000);
			yield* Effect.addFinalizer(() => Effect.sync(() => chmodSync(locked, 0o755)));
			const error = yield* Effect.flip(plumbing.mount(cloneSpec(w, { path: join(locked, "x") })));
			assert.strictEqual(error._tag, "MountGitError");
			assert.strictEqual(error.operation, "stat");
			chmodSync(locked, 0o755);
			assert.deepStrictEqual(yield* fs.readDirectory(locked), []);
		}).pipe(Effect.scoped),
	);

	it.effect("a bare repository at the path is a Directory, not an error; mount skips it", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w);
			mkdirSync(spec.path, { recursive: true });
			gitOut(spec.path, ["init", "-q", "--bare"]);
			assert.strictEqual((yield* plumbing.inspect(spec, { fetch: false }))._tag, "Directory");
			const out = yield* plumbing.mount(spec);
			assert.strictEqual(reasonOf(out), "not-a-repository");
		}),
	);

	it.effect("an unborn HEAD with an origin is skipped as unborn, never reported unchanged", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w);
			mkdirSync(spec.path, { recursive: true });
			gitOut(spec.path, ["init", "-q", "-b", "main"]);
			gitOut(spec.path, ["remote", "add", "origin", w.remote.url]);
			assert.strictEqual(repo(yield* plumbing.inspect(spec, { fetch: false })).head, "");
			for (const run of [plumbing.update(spec), plumbing.mount(spec)]) {
				const out = yield* run;
				assert.strictEqual(out.action, "skipped");
				assert.strictEqual(reasonOf(out), "unborn");
			}
		}),
	);

	it.effect("a followed branch nobody can name is skipped, not unchanged", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = submoduleSpec(w);
			yield* plumbing.mount(spec);
			gitOut(spec.path, ["checkout", "-q", "--detach"]);
			gitOut(spec.path, ["remote", "set-head", "origin", "-d"]);
			// The remote's HEAD names a branch that does not exist: ls-remote has no HEAD symref to report.
			gitOut(w.remote.path, ["symbolic-ref", "HEAD", "refs/heads/nowhere"]);
			const out = yield* untouched(spec.path, plumbing.update(spec));
			assert.strictEqual(out.action, "skipped");
			assert.strictEqual(reasonOf(out), "no-followed-branch");
		}),
	);
});

layer(PlumbingLive)("MountPlumbing: messages carry no credentials and no local path", (it) => {
	const closedPort = Effect.promise(
		() =>
			new Promise<number>((resolve, reject) => {
				const server = createServer();
				server.listen(0, "127.0.0.1", () => {
					const address = server.address();
					const port = typeof address === "object" && address !== null ? address.port : 0;
					server.close(() => resolve(port));
				});
				server.on("error", reject);
			}),
	);

	it.effect("a validation failure, a refusal and a MountGitError never echo the secret", () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const port = yield* closedPort;
			const validation = yield* Effect.flip(
				plumbing.mount(cloneSpec(w, { url: "https://alice:SECRETTOKEN@h.invalid/x\nsecond" })),
			);
			assert.strictEqual(validation.operation, "validate");
			assert.notInclude(validation.message, "SECRETTOKEN");
			assert.include(validation.message, "<redacted>");

			const refused = yield* plumbing.mount(
				cloneSpec(w, { url: `https://alice:SECRETTOKEN@127.0.0.1:${String(port)}/x/y.git` }),
			);
			assert.strictEqual(refused.action, "unavailable");
			assert.notInclude(detailOf(refused), "SECRETTOKEN");

			const spec = cloneSpec(w, { url: "https://alice:SECRETTOKEN@127.0.0.1:1/x.git" });
			yield* fs.makeDirectory(join(w.superRoot, "vendor"), { recursive: true });
			yield* fs.writeFileString(spec.path, "in the way");
			const failed = yield* Effect.flip(plumbing.mount(spec));
			assert.strictEqual(failed._tag, "MountGitError");
			assert.notInclude(JSON.stringify(failed), "SECRETTOKEN");
			assert.notInclude(failed.message, w.superRoot);
		}),
	);

	it.effect("the detail of each offline refusal is git's own line, without noise or a local path", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const port = yield* closedPort;
			const cases: ReadonlyArray<readonly [string, RegExp]> = [
				[
					"file:///nonexistent/okfit-none.git",
					/^fatal: '\/nonexistent\/okfit-none\.git' does not appear to be a git repository$/,
				],
				[
					`https://127.0.0.1:${String(port)}/x/y.git`,
					/^fatal: unable to access 'https:\/\/127\.0\.0\.1:\d+\/x\/y\.git\/': Failed to connect/,
				],
				[
					`ssh://git@127.0.0.1:${String(port)}/x/y.git`,
					/^ssh: connect to host 127\.0\.0\.1 port \d+: Connection refused$/,
				],
			];
			for (const [url, expected] of cases) {
				for (const make of [cloneSpec, submoduleSpec]) {
					const out = yield* plumbing.mount(make(w, { url }));
					assert.strictEqual(out.action, "unavailable", `${make.name} ${url}`);
					assert.match(detailOf(out), expected, `${make.name} ${url}`);
					assert.notInclude(detailOf(out), "Cloning into");
					assert.notInclude(detailOf(out), w.superRoot);
				}
			}
		}),
	);

	it.effect("a failed submodule add names what it left behind, relative to the superproject, and removes nothing", () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = submoduleSpec(w, { branch: some("nope") });
			const error = yield* Effect.flip(plumbing.mount(spec));
			assert.strictEqual(error._tag, "MountGitError");
			assert.strictEqual(error.operation, "submodule-add");
			const leftPath = yield* fs.exists(spec.path);
			const leftModule = yield* fs.exists(join(w.superRoot, ".git", "modules", "docs"));
			assert.isTrue(leftPath || leftModule, "git left something, or this test proves nothing about the message");
			if (leftPath) assert.include(error.message, "vendor/docs");
			if (leftModule) assert.include(error.message, ".git/modules/docs");
			assert.include(error.message, "nothing was removed");
			assert.notInclude(error.message, w.superRoot);
		}),
	);
});

layer(PlumbingLive)("MountPlumbing: skips over a present clone are byte-identical for mount too", (it) => {
	it.effect("another branch, detached and ahead", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w);
			yield* plumbing.mount(spec);
			yield* w.remote.push({ "a/new.md": "n\n" }, "more");
			gitOut(spec.path, ["stash", "list"]);

			gitOut(spec.path, ["checkout", "-q", "-b", "topic"]);
			assert.strictEqual(reasonOf(yield* untouched(spec.path, plumbing.mount(spec))), "other-branch");
			gitOut(spec.path, ["checkout", "-q", "main"]);

			gitOut(spec.path, ["checkout", "-q", "--detach"]);
			assert.strictEqual(reasonOf(yield* untouched(spec.path, plumbing.mount(spec))), "detached");
			gitOut(spec.path, ["checkout", "-q", "main"]);

			gitOut(spec.path, ["commit", "-q", "--allow-empty", "-m", "local"]);
			gitOut(spec.path, ["tag", "mine"]);
			assert.strictEqual(reasonOf(yield* untouched(spec.path, plumbing.mount(spec))), "diverged");
		}),
	);

	it.effect("inspect({ fetch: true }) with a branch the remote lacks is a MountGitError", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w);
			yield* plumbing.mount(spec);
			const error = yield* Effect.flip(plumbing.inspect({ ...spec, branch: some("nope") }, { fetch: true }));
			assert.strictEqual(error._tag, "MountGitError");
			assert.strictEqual(error.operation, "fetch");
		}),
	);

	it.effect("a superproject that is not a repository: cloned, nothing excluded, nothing failed", () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const plain = join(w.dir, "plain");
			yield* fs.makeDirectory(plain);
			const spec = cloneSpec(w, { superproject: plain, path: join(plain, "docs") });
			const out = yield* plumbing.mount(spec);
			assert.strictEqual(out.action, "cloned");
			assert.isFalse(yield* fs.exists(join(plain, ".git")));
		}),
	);
});

// `leftBehind` and `untrackedDirectories` of sparseCheckoutSet cannot be reached here: a checkout with an edited
// tracked file is `dirty` and skipped before the call, an untracked directory is dirty too, and an ignored file is
// caught by `ignored-files`. Only a change that races the call (an edit between the status read and the set) could
// make git leave a path behind; the detail text for it is unit-pinned by nothing for that reason.

// The same list, in forms git spells differently, is one selection: no `set` call after the first.
plainIt.describe("MountPlumbing: a sparse list is compared as git reads it", () => {
	plainIt.effect("an entry covered by an ancestor and a doubled slash are the same selection", () =>
		Effect.gen(function* () {
			const calls: Array<ReadonlyArray<string>> = [];
			yield* Effect.gen(function* () {
				const w = yield* makeWorld;
				const plumbing = yield* MountPlumbing;
				const spec = cloneSpec(w, { sparse: some(["a", "a/x", "b//c"]) });
				yield* plumbing.mount(spec);
				assert.deepStrictEqual(calls, [["a", "b/c"]]);
				yield* plumbing.mount(spec);
				yield* plumbing.mount({ ...spec, sparse: some(["b/c/", "a"]) });
				assert.strictEqual(calls.length, 1, "no repeat set");
			}).pipe(Effect.provide(recordingPlumbing(calls)));
		}),
	);
});
