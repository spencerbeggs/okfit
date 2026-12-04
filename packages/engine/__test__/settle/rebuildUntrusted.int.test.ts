/**
 * @module-tag int
 */

// Armed fixtures for rebuildEntry: the checkout is another repository's content. Its hooks (every name git documents)
// must not run in any worktree a rebuild makes, its commit, or its push; its fsmonitor and gpg.program, set in the
// checkout's own config, refuse the rebuild before they can run. Every marker is written OUTSIDE the checkout, and
// each test's control first shows plain git in an identical clone DOES write it.
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, layer, it as plain } from "@effect/vitest";
import { GitFixture } from "@effected/git/testing";
import { PullRequestInfo } from "@effected/github";
import { Effect } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { InFlightEntry } from "../../src/submit/index.js";
import type { SettleWorld } from "../utils/settleWorld.js";
import { jobFor, pushOnBranch, rebuild, submittedEntry } from "../utils/settleWorld.js";
import {
	NOTE,
	armHooks,
	fakeGitHub,
	fakeGpg,
	makeWorld,
	markerScript,
	markersIn,
	submitPlatform,
	upstreamAdds,
} from "../utils/submitWorld.js";

type Github = ReturnType<typeof fakeGitHub>;

const MOVE = { "alpha/index.md": "# changed upstream\n" };

const setups: ReadonlyArray<
	readonly [
		string,
		(
			world: SettleWorld,
			github: Github,
			entry: InFlightEntry,
		) => Effect.Effect<unknown, unknown, ChildProcessSpawner.ChildProcessSpawner>,
	]
> = [
	["Pushed", (world) => upstreamAdds(world, MOVE)],
	["Conflict", (world) => upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nOther.") })],
	[
		"Invalid",
		(world) =>
			upstreamAdds(world, {
				"alpha/okfit.toml": '[bundle]\npath = "."\nprofile = "none"\n[lint]\nbroken_links = "error"\n',
				"alpha/other.md": NOTE("\n\nSee [missing](./missing.md)."),
			}),
	],
	["Foreign", (world, _github, entry) => pushOnBranch(world, entry.branch, { "alpha/theirs.md": NOTE("\n\nTheirs.") })],
	[
		"InQueue",
		(world, github) =>
			Effect.gen(function* () {
				yield* upstreamAdds(world, MOVE);
				const pull = github.pulls.pulls.get(1);
				if (pull !== undefined) pull.standing = { queue: "QUEUED" };
			}),
	],
	[
		"NotOpen",
		(world, github) =>
			Effect.gen(function* () {
				yield* upstreamAdds(world, MOVE);
				const pull = github.pulls.pulls.get(1);
				if (pull !== undefined) pull.info = PullRequestInfo.make({ ...pull.info, state: "closed" });
			}),
	],
];

layer(submitPlatform)("rebuildEntry, armed", (it) => {
	it.effect("every result with every hook armed runs no hook (control: plain git runs them)", () => {
		return Effect.gen(function* () {
			const control = yield* makeWorld();
			const controlMarkers = join(control.dir, "control-markers");
			armHooks(control.checkout, controlMarkers);
			yield* GitFixture.git(control.checkout, ["commit", "-q", "--allow-empty", "-m", "control"]);
			yield* GitFixture.git(control.checkout, ["checkout", "-q", "-b", "control-branch"]);
			yield* GitFixture.git(control.checkout, ["push", "-q", control.remote.url, "HEAD:refs/heads/control-pushed"]);
			for (const hook of ["pre-commit", "commit-msg", "post-commit", "post-checkout", "pre-push"]) {
				assert.include(markersIn(controlMarkers), hook, `control: git must run ${hook}, or the test proves nothing`);
			}

			for (const [tag, setup] of setups) {
				// A pull request of its own per path: the fake numbers them from 1 in each.
				const github = fakeGitHub();
				yield* Effect.gen(function* () {
					const world = yield* makeWorld();
					const markers = join(world.dir, "markers");
					const entry = yield* submittedEntry(world, github, `fix-${tag.toLowerCase()}`);
					yield* setup(world, github, entry);
					// The job's own fetch is the harness's plain git: arm the hooks after it, so only the rebuild is measured.
					const job = yield* jobFor(world);
					armHooks(world.checkout, markers);
					const result = yield* rebuild(github, job, entry);
					assert.strictEqual(result._tag, tag, JSON.stringify(result));
					assert.deepStrictEqual(markersIn(markers), [], `${tag}: a checkout hook ran`);
				}).pipe(Effect.provide(github.layer));
			}
		});
	});

	it.effect("a checkout whose config names an fsmonitor or a gpg program refuses the rebuild; neither runs", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			yield* upstreamAdds(world, MOVE);
			// Controls: an identical clone runs both when git is asked to.
			const control = join(world.dir, "control");
			yield* GitFixture.git(world.dir, ["clone", "-q", world.remote.url, control]);
			yield* GitFixture.git(control, [
				"config",
				"core.fsmonitor",
				markerScript(join(world.dir, "c-fsm.sh"), join(world.dir, "control-fsmonitor.marker")),
			]);
			yield* GitFixture.git(control, [
				"config",
				"gpg.program",
				fakeGpg(join(world.dir, "c-gpg.sh"), join(world.dir, "control-gpg.marker")),
			]);
			yield* GitFixture.git(control, ["status", "--porcelain"]);
			yield* GitFixture.git(control, ["commit", "-q", "--allow-empty", "-S", "-m", "signed"]);
			assert.include(markersIn(world.dir), "control-fsmonitor.marker", "control: git runs the fsmonitor");
			assert.include(markersIn(world.dir), "control-gpg.marker", "control: git runs the gpg program");

			const fsmonitor = markerScript(join(world.dir, "fsm.sh"), join(world.dir, "fsmonitor.marker"));
			const gpg = fakeGpg(join(world.dir, "gpg.sh"), join(world.dir, "gpg.marker"));
			const before = yield* world.remote.head(entry.branch);
			const job = yield* jobFor(world);
			for (const [key, value] of [
				["core.fsmonitor", fsmonitor],
				["gpg.program", gpg],
			] as const) {
				yield* GitFixture.git(world.checkout, ["config", key, value]);
				const failure = yield* Effect.flip(rebuild(github, job, entry));
				assert.notInclude(failure.message, value, "a value is never printed");
				yield* GitFixture.git(world.checkout, ["config", "--unset", key]);
			}
			assert.notInclude(markersIn(world.dir), "fsmonitor.marker");
			assert.notInclude(markersIn(world.dir), "gpg.marker");
			assert.strictEqual(yield* world.remote.head(entry.branch), before);
		}).pipe(Effect.provide(github.layer));
	});
});

plain.live("a signing rebuild that times out runs no hook either", () => {
	const github = fakeGitHub();
	return Effect.gen(function* () {
		const world = yield* makeWorld();
		const entry = yield* submittedEntry(world, github);
		const markers = join(world.dir, "markers");
		yield* upstreamAdds(world, MOVE);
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
		armHooks(world.checkout, markers);
		const result = yield* rebuild(github, job, entry, { signTimeoutMillis: 400 });
		assert.deepStrictEqual(result, { _tag: "SigningUnavailable" });
		assert.deepStrictEqual(markersIn(markers), []);
	}).pipe(Effect.provide(github.layer), Effect.provide(submitPlatform));
});
