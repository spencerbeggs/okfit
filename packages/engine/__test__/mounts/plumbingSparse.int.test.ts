/**
 * @module-tag int
 */

// A sparse change that drops a directory must not delete work git hides from `status`: a tracked file flagged
// skip-worktree or assume-unchanged that exists on disk with a local edit. Files OUTSIDE the cone legitimately carry
// skip-worktree and are absent from disk: they never block.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, layer } from "@effect/vitest";
import type { MountOutcome } from "@okfit/engine";
import { MountPlumbing } from "@okfit/engine";
import { Effect, FileSystem, Option } from "effect";
import { PlumbingLive, cloneSpec, makeWorld, submoduleSpec } from "../utils/mounts.js";
import { gitOut } from "../utils/remotes.js";

const reasonOf = (outcome: MountOutcome): string | undefined => Option.getOrUndefined(outcome.reason);
const detailOf = (outcome: MountOutcome): string => Option.getOrElse(outcome.detail, () => "");
const some = <A>(a: A) => Option.some(a);

layer(PlumbingLive)(
	"MountPlumbing: a flagged tracked file with a local edit blocks a sparse change that drops it",
	(it) => {
		for (const [flag, label] of [
			["--skip-worktree", "skip-worktree"],
			["--assume-unchanged", "assume-unchanged"],
		] as const) {
			for (const kind of ["clone", "submodule"] as const) {
				it.effect(
					`${label} (${kind}): skipped as dirty naming the path, the edit survives, and git itself would delete it`,
					() =>
						Effect.gen(function* () {
							const fs = yield* FileSystem.FileSystem;
							const plumbing = yield* MountPlumbing;
							const w = yield* makeWorld;
							const spec = kind === "clone" ? cloneSpec(w) : submoduleSpec(w);
							yield* plumbing.mount(spec);
							gitOut(spec.path, ["update-index", flag, "b/f.md"]);
							writeFileSync(join(spec.path, "b", "f.md"), "my local edit\n");
							const out = yield* plumbing.mount({ ...spec, sparse: some(["a"]) });
							assert.strictEqual(out.action, "skipped");
							assert.strictEqual(reasonOf(out), "dirty");
							assert.include(detailOf(out), "b/f.md");
							assert.notInclude(detailOf(out), spec.path, "no absolute path");
							assert.strictEqual(yield* fs.readFileString(join(spec.path, "b", "f.md")), "my local edit\n");
							// The control: raw git drops the directory and the edit goes with it (skip-worktree) or is lost the same way.
							if (flag === "--skip-worktree") {
								gitOut(spec.path, ["sparse-checkout", "set", "--cone", "a"]);
								assert.isFalse(yield* fs.exists(join(spec.path, "b", "f.md")), "control: git deleted the edited file");
							}
						}),
				);
			}
		}

		it.effect("files outside the cone carry skip-worktree and are absent: they never block the next change", () =>
			Effect.gen(function* () {
				const plumbing = yield* MountPlumbing;
				const w = yield* makeWorld;
				const spec = cloneSpec(w, { sparse: some(["a"]) });
				const first = yield* plumbing.mount(spec);
				assert.strictEqual(first.action, "cloned");
				// b/ and c/ are outside the cone: tracked, skip-worktree, not on disk. Moving to c, then back, is not blocked.
				const toC = yield* plumbing.mount({ ...spec, sparse: some(["c"]) });
				assert.strictEqual(toC.action, "unchanged", detailOf(toC));
				const toAB = yield* plumbing.mount({ ...spec, sparse: some(["a", "b"]) });
				assert.strictEqual(toAB.action, "unchanged", detailOf(toAB));
			}),
		);

		it.effect("a flagged file inside the kept cone does not block", () =>
			Effect.gen(function* () {
				const plumbing = yield* MountPlumbing;
				const w = yield* makeWorld;
				const spec = cloneSpec(w);
				yield* plumbing.mount(spec);
				gitOut(spec.path, ["update-index", "--assume-unchanged", "a/f.md"]);
				writeFileSync(join(spec.path, "a", "f.md"), "edit inside the cone\n");
				const out = yield* plumbing.mount({ ...spec, sparse: some(["a"]) });
				assert.strictEqual(out.action, "unchanged", detailOf(out));
			}),
		);
	},
);
