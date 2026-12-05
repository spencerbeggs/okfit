/**
 * @module-tag int
 */

// What the plumbing says about how current its answer is: `fetchedNow` (this operation fetched, so the counts are current),
// `fetchProblem` (a requested fetch the remote refused) and `pin.staged` (a new pin staged and not committed). Real git,
// temp directories outside the repository, a local `file://` remote, no network.

import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { assert, layer, it as plainIt } from "@effect/vitest";
import { Git, GitCommandError, UnknownRefError } from "@effected/git";
import { GitFixture } from "@effected/git/testing";
import type { MountState } from "@okfit/engine";
import { MountPlumbing } from "@okfit/engine";
import { Effect, FileSystem, Layer, Option } from "effect";
import { PlumbingLive, cloneSpec, makeWorld, submoduleSpec } from "../utils/mounts.js";
import { GitFixtureRewrite } from "../utils/network.js";
import { gitOut } from "../utils/remotes.js";

type RepoState = Extract<MountState, { _tag: "Repository" }>;

const repo = (state: MountState): RepoState => {
	if (state._tag !== "Repository") throw new Error(`expected a Repository, got ${state._tag}`);
	return state;
};

layer(PlumbingLive)("MountPlumbing: is the answer current", (it) => {
	it.effect(
		"inspect: fetchedNow only after a fetch that worked; a refused fetch is a fetchProblem, counts as last fetched",
		() =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const plumbing = yield* MountPlumbing;
				const w = yield* makeWorld;
				const spec = cloneSpec(w);
				yield* plumbing.mount(spec);
				yield* w.remote.push({ "a/new.md": "n\n" }, "more");

				const offline = repo(yield* plumbing.inspect(spec, { fetch: false }));
				assert.isUndefined(offline.fetchedNow);
				assert.isUndefined(offline.fetchProblem);

				const fetched = repo(yield* plumbing.inspect(spec, { fetch: true }));
				assert.strictEqual(fetched.fetchedNow, true);
				assert.strictEqual(fetched.behind, 1);
				assert.isUndefined(fetched.fetchProblem);

				// The remote is gone: control first (it was reachable above), then the refusal.
				yield* fs.remove(w.remote.path, { recursive: true });
				const refused = repo(yield* plumbing.inspect(spec, { fetch: true }));
				assert.isUndefined(refused.fetchedNow);
				assert.isString(refused.fetchProblem);
				assert.isAbove((refused.fetchProblem ?? "").length, 0);
				assert.notInclude(refused.fetchProblem ?? "", "\n");
				assert.strictEqual(refused.behind, 1, "the counts stay as last fetched");
			}),
	);

	it.effect("update and mount of a clone: fetchedNow after a fetch, not on a skip that came before it", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w);

			const cloned = yield* plumbing.mount(spec);
			assert.strictEqual(cloned.action, "cloned");
			assert.strictEqual(repo(cloned.state).fetchedNow, true, "a clone just made is current by construction");

			const same = yield* plumbing.update(spec);
			assert.strictEqual(same.action, "unchanged");
			assert.strictEqual(repo(same.state).fetchedNow, true);

			yield* w.remote.push({ "a/new.md": "n\n" }, "more");
			const moved = yield* plumbing.update(spec);
			assert.strictEqual(moved.action, "fast-forwarded");
			assert.strictEqual(repo(moved.state).fetchedNow, true);

			// Dirty: skipped before any fetch, so the counts are as last fetched.
			yield* w.remote.push({ "a/newer.md": "n\n" }, "even more");
			gitOut(spec.path, ["config", "user.name", "T"]);
			gitOut(spec.path, ["-c", "core.hooksPath=/dev/null", "status", "--porcelain"]);
			const fs = yield* FileSystem.FileSystem;
			yield* fs.writeFileString(join(spec.path, "root.md"), "edited\n");
			const dirty = yield* plumbing.update(spec);
			assert.strictEqual(dirty.action, "skipped");
			assert.isUndefined(repo(dirty.state).fetchedNow);

			// Another branch: also skipped before the fetch.
			yield* fs.writeFileString(join(spec.path, "root.md"), "root\n");
			gitOut(spec.path, ["checkout", "-q", "-B", "side"]);
			const other = yield* plumbing.update(spec);
			assert.strictEqual(other.action, "skipped");
			assert.isUndefined(repo(other.state).fetchedNow);
		}),
	);

	it.effect("a skip after the fetch (ahead) has fetchedNow", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const clone = cloneSpec(w);
			yield* plumbing.mount(clone);
			gitOut(clone.path, ["commit", "-q", "--allow-empty", "-m", "local work"]);
			const ahead = yield* plumbing.update(clone);
			assert.strictEqual(ahead.action, "skipped");
			assert.deepStrictEqual(ahead.reason, Option.some("ahead"));
			assert.strictEqual(repo(ahead.state).fetchedNow, true);
		}),
	);

	it.effect("mount of an initialised submodule runs no fetch; added and update do", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const sub = submoduleSpec(w);
			const added = yield* plumbing.mount(sub);
			assert.strictEqual(added.action, "added");
			assert.strictEqual(repo(added.state).fetchedNow, true);
			const again = yield* plumbing.mount(sub);
			assert.strictEqual(again.action, "unchanged");
			assert.isUndefined(repo(again.state).fetchedNow, "mount of an initialised submodule runs no fetch");
			const updated = yield* plumbing.update(sub);
			assert.strictEqual(repo(updated.state).fetchedNow, true);
		}),
	);
});

layer(PlumbingLive)("MountPlumbing: a new pin staged and not committed", (it) => {
	it.effect("pin.staged: set while the gitlink is staged, gone once the superproject commits it", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = submoduleSpec(w);

			const added = repo((yield* plumbing.mount(spec)).state);
			assert.strictEqual(Option.getOrThrow(added.pin).staged, true, "a gitlink HEAD does not record yet");

			gitOut(w.superRoot, ["commit", "-q", "-m", "add docs"]);
			const committed = repo(yield* plumbing.inspect(spec, { fetch: false }));
			assert.isUndefined(Option.getOrThrow(committed.pin).staged);

			const next = yield* w.remote.push({ "a/new.md": "n\n" }, "more");
			const pinned = yield* plumbing.update(spec);
			assert.strictEqual(pinned.action, "pinned");
			const state = repo(pinned.state);
			assert.deepStrictEqual(Option.getOrThrow(state.pin), { commit: next, moved: false, staged: true });
			// And a plain read says the same, later.
			assert.strictEqual(Option.getOrThrow(repo(yield* plumbing.inspect(spec, { fetch: false })).pin).staged, true);

			gitOut(w.superRoot, ["commit", "-q", "-m", "move the pin"]);
			assert.isUndefined(Option.getOrThrow(repo(yield* plumbing.inspect(spec, { fetch: false })).pin).staged);
		}),
	);
});

layer(PlumbingLive)("MountPlumbing: update of something that is not mounted", (it) => {
	it.effect(
		"nothing, an empty directory and an uninitialised submodule are `not-mounted`; a directory of other things is not a repository",
		() =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const plumbing = yield* MountPlumbing;
				const w = yield* makeWorld;
				const clone = cloneSpec(w);
				const nothing = yield* plumbing.update(clone);
				assert.strictEqual(nothing.action, "skipped");
				assert.deepStrictEqual(nothing.reason, Option.some("not-mounted"));
				assert.strictEqual(nothing.state._tag, "Missing");

				yield* fs.makeDirectory(clone.path, { recursive: true });
				assert.deepStrictEqual((yield* plumbing.update(clone)).reason, Option.some("not-mounted"));

				// control: a directory with other things in it is still the other reason
				yield* fs.writeFileString(join(clone.path, "mine.md"), "mine");
				const other = yield* plumbing.update(clone);
				assert.deepStrictEqual(other.reason, Option.some("not-a-repository"));
				assert.strictEqual(other.state._tag, "Directory");
				assert.strictEqual(yield* fs.readFileString(join(clone.path, "mine.md")), "mine");
			}),
	);

	it.effect("a submodule registered and not initialised is `not-mounted` and nothing is written", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			yield* plumbing.mount(submoduleSpec(w));
			gitOut(w.superRoot, ["commit", "-q", "-m", "add docs"]);
			const fresh = join(w.dir, "fresh");
			gitOut(w.dir, ["clone", "-q", w.superRoot, fresh]);
			const spec = submoduleSpec(w, { superproject: fresh, path: join(fresh, "vendor", "docs") });
			const before = gitOut(fresh, ["status", "--porcelain"]);
			const out = yield* plumbing.update(spec);
			assert.deepStrictEqual(out.reason, Option.some("not-mounted"));
			assert.strictEqual(out.state._tag, "Missing");
			assert.strictEqual(gitOut(fresh, ["status", "--porcelain"]), before);
		}),
	);
});

// What the superproject's HEAD records for a pin is read with `revParse`, which fails `UnknownRefError` for a path HEAD
// does not hold. Outside `layer(...)`: a nested provide would reuse the outer, already-built plumbing instead of the faulty one.
plainIt.describe("MountPlumbing: reading what the superproject's HEAD records for a pin", () => {
	const withRevParse = (
		revParse: (cwd: string, ref: string) => Effect.Effect<never, UnknownRefError | GitCommandError>,
	) => {
		const calls: Array<string> = [];
		const faults = GitFixture.faults({
			revParse: (original, cwd, ref) =>
				ref.startsWith("HEAD:")
					? Effect.suspend(() => {
							calls.push(ref);
							return revParse(cwd, ref);
						})
					: original(cwd, ref),
		});
		const Faulty = MountPlumbing.layer.pipe(
			Layer.provide(faults.layer.pipe(Layer.provide(Git.layer))),
			Layer.provideMerge(Layer.mergeAll(GitFixtureRewrite, NodeServices.layer)),
		);
		return { calls, Faulty };
	};

	plainIt.effect("a ref that names nothing reads as nothing committed: the pin is staged", () => {
		const { calls, Faulty } = withRevParse((cwd, ref) => Effect.fail(new UnknownRefError({ ref, cwd })));
		return Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const state = repo((yield* plumbing.mount(submoduleSpec(w))).state);
			assert.isAbove(calls.length, 0, "the fault ran");
			assert.strictEqual(Option.getOrThrow(state.pin).staged, true);
		}).pipe(Effect.scoped, Effect.provide(Faulty));
	});

	plainIt.effect("any other failure of the read is a failure, not 'nothing committed'", () => {
		const { calls, Faulty } = withRevParse((cwd, ref) =>
			Effect.fail(
				new GitCommandError({ kind: "failed", args: ["rev-parse", ref], cwd, stderr: "fatal: boom", detail: "boom" }),
			),
		);
		return Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const failure = yield* Effect.flip(plumbing.mount(submoduleSpec(w)));
			assert.isAbove(calls.length, 0, "the fault ran");
			assert.strictEqual(failure._tag, "MountGitError");
			assert.strictEqual(failure.operation, "superproject-pin");
		}).pipe(Effect.scoped, Effect.provide(Faulty));
	});
});
