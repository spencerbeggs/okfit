/**
 * @module-tag int
 */

// A regular file or a FIFO where a checkout goes is a skip, decided from the inspected state before any clone or
// submodule command runs: nothing is written and the report says `a file is in the way`.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, layer } from "@effect/vitest";
import { GitFixture } from "@effected/git/testing";
import { MountPlumbing, mountCheckouts } from "@okfit/engine";
import { Effect, Option } from "effect";
import { PlumbingLive, cloneSpec, makeWorld, recordedPlumbing, submoduleSpec } from "../utils/mounts.js";
import { gitOut } from "../utils/remotes.js";
import { setAt, writeTree } from "../utils/set.js";

const KINDS = [
	["a regular file", (target: string) => writeFileSync(target, "not a directory\n")],
	[
		"a FIFO",
		(target: string) => {
			const made = spawnSync("mkfifo", [target]);
			if (made.status !== 0) throw new Error(`mkfifo failed: ${String(made.stderr)}`);
		},
	],
] as const;

/** What a mount could have changed, read without opening the object in the way. */
const traces = (superRoot: string, target: string) => ({
	head: gitOut(superRoot, ["rev-parse", "HEAD"]),
	status: gitOut(superRoot, ["status", "--porcelain", "--ignored"]),
	gitmodules: existsSync(join(superRoot, ".gitmodules")),
	modules: existsSync(join(superRoot, ".git", "modules")),
	vendor: readdirSync(join(superRoot, "vendor")),
	type: statSync(target).isFIFO() ? "fifo" : "file",
});

layer(PlumbingLive)("a file or FIFO where a checkout goes", (it) => {
	for (const [label, put] of KINDS) {
		for (const kind of ["clone", "submodule"] as const) {
			it.effect(`${kind} over ${label}: mount skips with not-a-repository and writes nothing`, () =>
				Effect.gen(function* () {
					const plumbing = yield* MountPlumbing;
					const w = yield* makeWorld;
					const spec = kind === "clone" ? cloneSpec(w) : submoduleSpec(w);
					mkdirSync(join(w.superRoot, "vendor"), { recursive: true });
					put(spec.path);
					const before = traces(w.superRoot, spec.path);
					const outcome = yield* plumbing.mount(spec);
					assert.strictEqual(outcome.action, "skipped");
					assert.deepStrictEqual(outcome.reason, Option.some("not-a-repository"));
					assert.strictEqual(outcome.state._tag, "Directory");
					assert.deepStrictEqual(traces(w.superRoot, spec.path), before);
				}),
			);
		}
	}
});

const recorder = GitFixture.recorder();
layer(recordedPlumbing(recorder))("no clone or submodule command runs over a file in the way", (it) => {
	it.effect("the recorded git calls hold no clone, submoduleAdd or submoduleUpdate", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w);
			mkdirSync(join(w.superRoot, "vendor"), { recursive: true });
			writeFileSync(spec.path, "x\n");
			const outcome = yield* plumbing.mount(spec);
			assert.strictEqual(outcome.action, "skipped");
			for (const member of ["clone", "submoduleAdd", "submoduleUpdate"]) {
				assert.isFalse(recorder.called(member as never), `${member} was not called`);
			}
		}),
	);
});

layer(PlumbingLive)("bundles mount over a file in the way, as the report says it", (it) => {
	it.effect("a skip with the file wording, exit-0 data, no error", () =>
		Effect.gen(function* () {
			const w = yield* makeWorld;
			yield* writeTree(w.superRoot, {
				"okfit.toml": `[checkouts.docs]\nrepo = "o/docs"\npath = "vendor/docs"\nkind = "clone"\nurl = "${w.remote.url}"\n`,
			});
			mkdirSync(join(w.superRoot, "vendor"), { recursive: true });
			writeFileSync(join(w.superRoot, "vendor", "docs"), "x\n");
			const reports = yield* mountCheckouts(yield* setAt(w.superRoot), { names: [] });
			const report = reports[0];
			assert.isTrue(Option.isNone(report?.error ?? Option.none()));
			assert.deepStrictEqual(report?.action, Option.some("skipped"));
			assert.deepStrictEqual(report?.reason, Option.some("not-a-repository"));
			assert.strictEqual(report?.fileInTheWay, true);
			assert.strictEqual(report?.state, "unmanaged-directory");
		}),
	);
});
