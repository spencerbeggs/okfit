/**
 * @module-tag int
 */

// A clone whose `.git/config` sets `core.worktree` to another directory is not the top of a work tree of its own: it is
// left alone, and said so truthfully (not "no git repository").

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, layer } from "@effect/vitest";
import type { MountOutcome } from "@okfit/engine";
import { MountPlumbing } from "@okfit/engine";
import { Effect, Option } from "effect";
import { PlumbingLive, cloneSpec, makeWorld } from "../utils/mounts.js";
import { gitOut } from "../utils/remotes.js";

const reasonOf = (outcome: MountOutcome): string | undefined => Option.getOrUndefined(outcome.reason);

layer(PlumbingLive)("MountPlumbing: a clone whose git directory points at a work tree elsewhere", (it) => {
	it.effect("inspect, mount and update say so, change nothing, and a plain directory does not say it", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w);
			yield* plumbing.mount(spec);
			const elsewhere = join(w.dir, "elsewhere");
			mkdirSync(elsewhere);
			gitOut(spec.path, ["config", "--local", "core.worktree", elsewhere]);
			const config = join(spec.path, ".git", "config");
			const before = [readFileSync(config, "utf8"), readdirSync(elsewhere), readdirSync(spec.path)];
			const inspected = yield* plumbing.inspect(spec, { fetch: false });
			assert.strictEqual(inspected._tag, "Directory");
			assert.isTrue(inspected._tag === "Directory" && inspected.worktreeElsewhere === true);
			for (const run of [plumbing.mount(spec), plumbing.update(spec)]) {
				const out = yield* run;
				assert.strictEqual(out.action, "skipped");
				assert.strictEqual(reasonOf(out), "not-a-repository");
				assert.isTrue(out.state._tag === "Directory" && out.state.worktreeElsewhere === true);
			}
			assert.deepStrictEqual([readFileSync(config, "utf8"), readdirSync(elsewhere), readdirSync(spec.path)], before);
		}),
	);

	it.effect("a work tree set to a directory that contains the checkout is said to be elsewhere too", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w);
			yield* plumbing.mount(spec);
			// Relative to the git directory: `../..` is the directory that holds the checkout.
			gitOut(spec.path, ["config", "--local", "core.worktree", "../.."]);
			const config = join(spec.path, ".git", "config");
			const before = [readFileSync(config, "utf8"), readdirSync(spec.path)];
			const inspected = yield* plumbing.inspect(spec, { fetch: false });
			assert.isTrue(inspected._tag === "Directory" && inspected.worktreeElsewhere === true);
			for (const run of [plumbing.mount(spec), plumbing.update(spec)]) {
				const out = yield* run;
				assert.strictEqual(out.action, "skipped");
				assert.strictEqual(reasonOf(out), "not-a-repository");
				assert.isTrue(out.state._tag === "Directory" && out.state.worktreeElsewhere === true);
			}
			assert.deepStrictEqual([readFileSync(config, "utf8"), readdirSync(spec.path)], before);
		}),
	);

	it.effect("a directory of other things is a plain Directory, with no such word", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w);
			mkdirSync(spec.path, { recursive: true });
			writeFileSync(join(spec.path, "notes.txt"), "mine\n");
			const state = yield* plumbing.inspect(spec, { fetch: false });
			assert.strictEqual(state._tag, "Directory");
			assert.isUndefined(state._tag === "Directory" ? state.worktreeElsewhere : true);
		}),
	);

	it.effect("a corrupt .git (garbage HEAD) is NOT said to point elsewhere: it is a .git git cannot use", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w);
			yield* plumbing.mount(spec);
			writeFileSync(join(spec.path, ".git", "HEAD"), "garbage\n");
			const state = yield* plumbing.inspect(spec, { fetch: false });
			assert.strictEqual(state._tag, "Directory");
			assert.isTrue(state._tag === "Directory" && state.unusableGit === true);
			assert.isUndefined(state._tag === "Directory" ? state.worktreeElsewhere : true);
			for (const run of [plumbing.mount(spec), plumbing.update(spec)]) {
				const out = yield* run;
				assert.strictEqual(reasonOf(out), "not-a-repository");
				assert.isTrue(out.state._tag === "Directory" && out.state.unusableGit === true);
			}
		}),
	);
});
