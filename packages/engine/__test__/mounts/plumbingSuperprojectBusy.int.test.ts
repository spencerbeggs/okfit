/**
 * @module-tag int
 */

// `update` stages the submodule's new pin in the project's own repository. While that repository is in the middle of a
// merge, rebase or cherry-pick, or the gitlink itself is in conflict, a `git add` would resolve the conflict with okfit's
// choice or put the pin into the user's operation: the update is skipped before anything is fetched or moved.

import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, describe, layer } from "@effect/vitest";
import type { MountOutcome } from "@okfit/engine";
import { MountPlumbing } from "@okfit/engine";
import { Effect, Option } from "effect";
import { PlumbingLive, fingerprint, makeWorld, submoduleSpec } from "../utils/mounts.js";
import { gitOut, gitRun } from "../utils/remotes.js";

const reasonOf = (outcome: MountOutcome): string | undefined => Option.getOrUndefined(outcome.reason);
const detailOf = (outcome: MountOutcome): string => Option.getOrElse(outcome.detail, () => "");

/** A mounted, committed submodule whose remote has since moved on (so `update` would fast-forward and stage). */
const mountedWorld = Effect.gen(function* () {
	const plumbing = yield* MountPlumbing;
	const w = yield* makeWorld;
	const spec = submoduleSpec(w);
	yield* plumbing.mount(spec);
	writeFileSync(join(w.superRoot, "f.txt"), "base\n");
	gitOut(w.superRoot, ["add", "-A"]);
	gitOut(w.superRoot, ["commit", "-q", "-m", "add docs"]);
	yield* w.remote.push({ "a/new.md": "n\n" }, "more");
	return { plumbing, w, spec };
});

const unchanged = (spec: { readonly path: string; readonly superproject: string }) => ({
	index: gitOut(spec.superproject, ["ls-files", "-s", "-u"]),
	all: gitOut(spec.superproject, ["ls-files", "-s"]),
	status: gitOut(spec.superproject, ["status", "--porcelain"]),
	sub: fingerprint(spec.path),
});

layer(PlumbingLive)("MountPlumbing: update while the project's own repository is busy", (it) => {
	it.effect("control: a clean project stages the new pin", () =>
		Effect.gen(function* () {
			const { plumbing, spec } = yield* mountedWorld;
			const out = yield* plumbing.update(spec);
			assert.strictEqual(out.action, "pinned", `${reasonOf(out) ?? ""} ${detailOf(out)}`);
		}),
	);

	it.effect("a merge that conflicts on the gitlink: skipped, the conflict is not resolved, nothing moves", () =>
		Effect.gen(function* () {
			const { plumbing, w, spec } = yield* mountedWorld;
			const x = yield* w.remote.push({ "x.md": "x\n" }, "x", { branch: "bx" });
			const y = yield* w.remote.push({ "y.md": "y\n" }, "y", { branch: "by" });
			gitOut(w.superRoot, ["checkout", "-q", "-b", "other"]);
			gitOut(w.superRoot, ["update-index", "--cacheinfo", `160000,${x},vendor/docs`]);
			gitOut(w.superRoot, ["commit", "-q", "-m", "pin x"]);
			gitOut(w.superRoot, ["checkout", "-q", "main"]);
			gitOut(w.superRoot, ["update-index", "--cacheinfo", `160000,${y},vendor/docs`]);
			gitOut(w.superRoot, ["commit", "-q", "-m", "pin y"]);
			assert.notStrictEqual(gitRun(w.superRoot, ["merge", "other"]).status, 0, "the merge conflicts");
			assert.include(gitOut(w.superRoot, ["ls-files", "-u"]), "vendor/docs", "the gitlink is unmerged");
			const before = unchanged(spec);
			const out = yield* plumbing.update(spec);
			assert.strictEqual(out.action, "skipped", detailOf(out));
			assert.strictEqual(reasonOf(out), "in-progress");
			assert.include(detailOf(out), "merge");
			assert.deepStrictEqual(unchanged(spec), before, "index, status and the submodule are as they were");
			// The control: a raw `git add` resolves the conflict with whatever is checked out.
			gitOut(w.superRoot, ["add", "vendor/docs"]);
			assert.strictEqual(gitOut(w.superRoot, ["ls-files", "-u"]), "", "control: raw git resolves it");
		}),
	);

	it.effect("a conflicted gitlink with no operation named still skips, saying the pin is in conflict", () =>
		Effect.gen(function* () {
			const { plumbing, w, spec } = yield* mountedWorld;
			const x = yield* w.remote.push({ "x.md": "x\n" }, "x", { branch: "bx" });
			const y = yield* w.remote.push({ "y.md": "y\n" }, "y", { branch: "by" });
			gitOut(w.superRoot, ["checkout", "-q", "-b", "other"]);
			gitOut(w.superRoot, ["update-index", "--cacheinfo", `160000,${x},vendor/docs`]);
			gitOut(w.superRoot, ["commit", "-q", "-m", "pin x"]);
			gitOut(w.superRoot, ["checkout", "-q", "main"]);
			gitOut(w.superRoot, ["update-index", "--cacheinfo", `160000,${y},vendor/docs`]);
			gitOut(w.superRoot, ["commit", "-q", "-m", "pin y"]);
			gitRun(w.superRoot, ["merge", "other"]);
			// Abandon the merge state but keep the unmerged entries: only the conflict remains.
			for (const name of ["MERGE_HEAD", "MERGE_MODE", "MERGE_MSG"])
				rmSync(join(w.superRoot, ".git", name), { force: true });
			const before = unchanged(spec);
			const out = yield* plumbing.update(spec);
			assert.strictEqual(reasonOf(out), "in-progress");
			assert.include(detailOf(out), "conflict");
			assert.deepStrictEqual(unchanged(spec), before);
		}),
	);

	it.effect("a rebase stopped in the project: skipped, the pin never lands in the user's operation", () =>
		Effect.gen(function* () {
			const { plumbing, w, spec } = yield* mountedWorld;
			gitOut(w.superRoot, ["checkout", "-q", "-b", "topic"]);
			writeFileSync(join(w.superRoot, "f.txt"), "topic\n");
			gitOut(w.superRoot, ["commit", "-q", "-am", "topic"]);
			gitOut(w.superRoot, ["checkout", "-q", "main"]);
			writeFileSync(join(w.superRoot, "f.txt"), "main\n");
			gitOut(w.superRoot, ["commit", "-q", "-am", "main"]);
			gitOut(w.superRoot, ["checkout", "-q", "topic"]);
			assert.notStrictEqual(gitRun(w.superRoot, ["rebase", "main"]).status, 0, "the rebase stops");
			const before = unchanged(spec);
			const out = yield* plumbing.update(spec);
			assert.strictEqual(reasonOf(out), "in-progress");
			assert.include(detailOf(out), "rebase");
			assert.deepStrictEqual(unchanged(spec), before);
		}),
	);

	it.effect("a cherry-pick stopped in the project: skipped", () =>
		Effect.gen(function* () {
			const { plumbing, w, spec } = yield* mountedWorld;
			gitOut(w.superRoot, ["checkout", "-q", "-b", "topic"]);
			writeFileSync(join(w.superRoot, "f.txt"), "topic\n");
			gitOut(w.superRoot, ["commit", "-q", "-am", "topic"]);
			gitOut(w.superRoot, ["checkout", "-q", "main"]);
			writeFileSync(join(w.superRoot, "f.txt"), "main\n");
			gitOut(w.superRoot, ["commit", "-q", "-am", "main"]);
			assert.notStrictEqual(gitRun(w.superRoot, ["cherry-pick", "topic"]).status, 0, "the cherry-pick stops");
			const before = unchanged(spec);
			const out = yield* plumbing.update(spec);
			assert.strictEqual(reasonOf(out), "in-progress");
			assert.include(detailOf(out), "cherry-pick");
			assert.deepStrictEqual(unchanged(spec), before);
		}),
	);

	describe("mount of a MISSING submodule", () => {
		const midMerge = (w: { readonly superRoot: string }) => {
			writeFileSync(join(w.superRoot, "f.txt"), "base\n");
			gitOut(w.superRoot, ["add", "-A"]);
			gitOut(w.superRoot, ["commit", "-q", "-m", "base"]);
			gitOut(w.superRoot, ["checkout", "-q", "-b", "topic"]);
			writeFileSync(join(w.superRoot, "f.txt"), "topic\n");
			gitOut(w.superRoot, ["commit", "-q", "-am", "topic"]);
			gitOut(w.superRoot, ["checkout", "-q", "main"]);
			writeFileSync(join(w.superRoot, "f.txt"), "main\n");
			gitOut(w.superRoot, ["commit", "-q", "-am", "main"]);
			assert.notStrictEqual(gitRun(w.superRoot, ["merge", "topic"]).status, 0, "the merge conflicts");
		};

		it.effect("control: a clean project mounts it", () =>
			Effect.gen(function* () {
				const plumbing = yield* MountPlumbing;
				const w = yield* makeWorld;
				const out = yield* plumbing.mount(submoduleSpec(w));
				assert.strictEqual(out.action, "added", detailOf(out));
			}),
		);

		it.effect("mid-merge: skipped as in-progress, nothing staged, nothing registered", () =>
			Effect.gen(function* () {
				const plumbing = yield* MountPlumbing;
				const w = yield* makeWorld;
				midMerge(w);
				const before = {
					index: gitOut(w.superRoot, ["ls-files", "-s", "-u"]),
					status: gitOut(w.superRoot, ["status", "--porcelain"]),
				};
				const out = yield* plumbing.mount(submoduleSpec(w));
				assert.strictEqual(out.action, "skipped", detailOf(out));
				assert.strictEqual(reasonOf(out), "in-progress");
				assert.include(detailOf(out), "merge");
				assert.deepStrictEqual(
					{
						index: gitOut(w.superRoot, ["ls-files", "-s", "-u"]),
						status: gitOut(w.superRoot, ["status", "--porcelain"]),
					},
					before,
				);
				assert.isFalse(existsSync(join(w.superRoot, ".gitmodules")));
			}),
		);

		it.effect("a registered, uninitialised submodule is not initialised mid-merge either", () =>
			Effect.gen(function* () {
				const plumbing = yield* MountPlumbing;
				const w = yield* makeWorld;
				const spec = submoduleSpec(w);
				yield* plumbing.mount(spec);
				gitOut(w.superRoot, ["commit", "-q", "-m", "add docs"]);
				midMerge(w);
				gitOut(w.superRoot, ["submodule", "deinit", "-q", "-f", "--", "vendor/docs"]);
				gitRun(w.superRoot, ["config", "--unset", "submodule.docs.url"]);
				rmSync(join(w.superRoot, ".git", "modules"), { recursive: true, force: true });
				const out = yield* plumbing.mount(spec);
				assert.strictEqual(reasonOf(out), "in-progress", detailOf(out));
			}),
		);
	});

	for (const [verb, kind] of [
		["cherry-pick", "cherry-pick"],
		["revert", "revert"],
	] as const) {
		it.effect(`a multi-commit ${verb} paused between commits (sequencer/, no marker file): skipped as ${kind}`, () =>
			Effect.gen(function* () {
				const { plumbing, w, spec } = yield* mountedWorld;
				gitOut(w.superRoot, ["checkout", "-q", "-b", "topic"]);
				for (const text of ["one", "two"]) {
					writeFileSync(join(w.superRoot, "f.txt"), `${text}\n`);
					gitOut(w.superRoot, ["commit", "-q", "-am", text]);
				}
				gitOut(w.superRoot, ["checkout", "-q", "main"]);
				writeFileSync(join(w.superRoot, "f.txt"), "main\n");
				gitOut(w.superRoot, ["commit", "-q", "-am", "main"]);
				const args =
					verb === "cherry-pick" ? ["cherry-pick", "topic~1", "topic"] : ["revert", "--no-edit", "topic", "topic~1"];
				assert.notStrictEqual(gitRun(w.superRoot, args).status, 0, "the sequence stops");
				// Resolve the stopped commit by hand and commit it: the marker file goes, the sequence stays.
				writeFileSync(join(w.superRoot, "f.txt"), "resolved\n");
				gitOut(w.superRoot, ["add", "f.txt"]);
				gitOut(w.superRoot, ["commit", "-q", "-m", "by hand"]);
				const gitDir = gitOut(w.superRoot, ["rev-parse", "--absolute-git-dir"]);
				assert.isTrue(existsSync(join(gitDir, "sequencer")), "the sequence is paused");
				for (const marker of ["CHERRY_PICK_HEAD", "REVERT_HEAD", "MERGE_HEAD"]) {
					assert.isFalse(existsSync(join(gitDir, marker)), `no ${marker}`);
				}
				const before = unchanged(spec);
				const out = yield* plumbing.update(spec);
				assert.strictEqual(reasonOf(out), "in-progress", detailOf(out));
				assert.include(detailOf(out), kind);
				assert.deepStrictEqual(unchanged(spec), before);
			}),
		);
	}
});
