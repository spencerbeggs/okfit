/**
 * @module-tag int
 */

// Armed fixtures for rebuildCheckout: the checkout is another repository's content. Its hooks must not run in the side
// tree, its commits, the switch or the applies afterwards; an fsmonitor or a smudge filter in its own config refuses
// the rebuild before either can run. Every marker is written OUTSIDE the checkout, and each test's control first shows
// plain git in an identical setup DOES write it.
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { assert, layer } from "@effect/vitest";
import type { GitSpawn } from "@effected/git/testing";
import { GitFixture } from "@effected/git/testing";
import { Effect, Option } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { assertAllowed } from "../../src/settle/change.js";
import type { CheckoutPlan } from "../../src/settle/checkout.js";
import { patchPathFor, rebuildCheckout } from "../../src/settle/checkout.js";
import type { SettleWorld } from "../utils/settleWorld.js";
import { checkoutState, jobFor, localEntry, recordedOf, workingEntry } from "../utils/settleWorld.js";
import { subcommand } from "../utils/spawns.js";
import {
	NOTE,
	armHooks,
	fakeGpg,
	makeWorld,
	markerScript,
	markersIn,
	seedKnowledge,
	submitPlatform,
	upstreamAdds,
} from "../utils/submitWorld.js";

/** A plan for `world`, its recorded local commits every one {@link localEntry} made there. */
const plan = (world: SettleWorld, over: Partial<CheckoutPlan> = {}): CheckoutPlan => ({
	keep: [],
	marked: Option.none(),
	withdraw: Option.none(),
	recorded: recordedOf(world),
	...over,
});

const commitArgs = ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q"];

/** Each path through rebuildCheckout: its setup returns the plan, run once the hooks are armed. */
const paths: ReadonlyArray<
	readonly [
		string,
		(
			world: SettleWorld,
		) => Effect.Effect<(gitDir: string) => CheckoutPlan, unknown, ChildProcessSpawner.ChildProcessSpawner>,
	]
> = [
	[
		"Land, nothing left",
		(world) =>
			Effect.gen(function* () {
				yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nMore.") });
				yield* upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nMore.") });
				return () => plan(world);
			}),
	],
	[
		"Land with a keep entry and a clashing unsubmitted edit",
		(world) =>
			Effect.gen(function* () {
				yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nMore.") }, 1);
				const keep = yield* localEntry(world, "fix-b", { "beta/idea.md": NOTE("\n\nBeta.") }, 2);
				yield* upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nMore."), "beta/other.md": NOTE("\n\nUp.") });
				yield* world.write("beta/other.md", NOTE("\n\nMine."));
				return () => plan(world, { keep: [keep] });
			}),
	],
	[
		"Land where the apply writes a new file (a staged one the switch removed)",
		(world) =>
			Effect.gen(function* () {
				yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nMore.") });
				yield* upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nMore.") });
				yield* world.write("alpha/staged.md", NOTE("\n\nStaged."));
				yield* GitFixture.git(world.checkout, ["add", "alpha/staged.md"]);
				return () => plan(world);
			}),
	],
	[
		"Resolve",
		(world) =>
			Effect.gen(function* () {
				const marked = yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nMine.") });
				yield* upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nTheirs.") });
				return () => plan(world, { marked: Option.some(marked) });
			}),
	],
	[
		"Withdraw",
		(world) =>
			Effect.gen(function* () {
				const closed = yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nWithdrawn.") });
				yield* world.write("beta/idea.md", NOTE("\n\nBeta mine."));
				return (gitDir) =>
					plan(world, { withdraw: Option.some({ entry: closed, patchPath: patchPathFor(gitDir, closed) }) });
			}),
	],
	[
		"Withdraw of a working entry",
		(world) =>
			Effect.gen(function* () {
				const closed = yield* workingEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nWorking.") });
				return (gitDir) =>
					plan(world, { withdraw: Option.some({ entry: closed, patchPath: patchPathFor(gitDir, closed) }) });
			}),
	],
];

layer(submitPlatform)("rebuildCheckout, armed", (it) => {
	it.effect("every path with every hook armed runs no hook (control: plain git runs them)", () =>
		Effect.gen(function* () {
			const control = yield* makeWorld();
			const controlMarkers = join(control.dir, "control-markers");
			armHooks(control.checkout, controlMarkers);
			yield* GitFixture.git(control.checkout, [...commitArgs, "--allow-empty", "-m", "control"]);
			yield* GitFixture.git(control.checkout, ["checkout", "-q", "-b", "control-branch"]);
			yield* GitFixture.git(control.checkout, [...commitArgs, "--allow-empty", "-m", "ahead"]);
			yield* GitFixture.git(control.checkout, ["checkout", "-q", "main"]);
			yield* GitFixture.git(control.checkout, ["merge", "-q", "--ff-only", "control-branch"]);
			for (const hook of ["pre-commit", "commit-msg", "post-commit", "post-checkout", "post-merge"]) {
				assert.include(markersIn(controlMarkers), hook, `control: git must run ${hook}, or the test proves nothing`);
			}

			for (const [label, setup] of paths) {
				const world = yield* makeWorld();
				const markers = join(world.dir, "markers");
				const planFor = yield* setup(world);
				const job = yield* jobFor(world);
				armHooks(world.checkout, markers);
				const result = yield* rebuildCheckout(job, planFor(job.gitDir));
				assert.isDefined(result, label);
				assert.deepStrictEqual(markersIn(markers), [], `${label}: a checkout hook ran`);
			}
		}),
	);

	it.effect("an fsmonitor or a smudge filter in the checkout's own config refuses the rebuild; neither runs", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* seedKnowledge(world, { ".gitattributes": "alpha/*.md filter=x\n" });
			yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nMore.") });
			yield* upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nMore.") });
			yield* world.write("alpha/new.md", NOTE("\n\nNew."));

			// Controls: an identical clone runs both when plain git is asked to.
			const control = join(world.dir, "control");
			yield* GitFixture.git(world.dir, ["clone", "-q", world.remote.path, control]);
			const controlFsmonitor = join(world.dir, "control-fsmonitor.marker");
			const controlSmudge = join(world.dir, "control-smudge.marker");
			yield* GitFixture.git(control, [
				"config",
				"core.fsmonitor",
				markerScript(join(world.dir, "c-fsm.sh"), controlFsmonitor),
			]);
			yield* GitFixture.git(control, ["status", "--porcelain"]);
			yield* GitFixture.git(control, ["config", "--unset", "core.fsmonitor"]);
			yield* GitFixture.git(control, [
				"config",
				"filter.x.smudge",
				markerScript(join(world.dir, "c-smudge.sh"), controlSmudge, "cat\n"),
			]);
			rmSync(join(control, "alpha/idea.md"));
			yield* GitFixture.git(control, ["checkout", "--", "alpha/idea.md"]);
			assert.include(markersIn(world.dir), "control-fsmonitor.marker", "control: git runs the fsmonitor");
			assert.include(markersIn(world.dir), "control-smudge.marker", "control: git runs the smudge filter");
			yield* GitFixture.git(control, [
				"config",
				"gpg.program",
				fakeGpg(join(world.dir, "c-gpg.sh"), join(world.dir, "control-gpg.marker")),
			]);
			yield* GitFixture.git(control, [
				"-c",
				"user.name=t",
				"-c",
				"user.email=t@t",
				"commit",
				"-q",
				"--allow-empty",
				"-S",
				"-m",
				"signed",
			]);
			assert.include(markersIn(world.dir), "control-gpg.marker", "control: git runs the gpg program");

			const job = yield* jobFor(world);
			const hooks = join(world.dir, "markers");
			armHooks(world.checkout, hooks);
			const armed = [
				["core.fsmonitor", markerScript(join(world.dir, "fsm.sh"), join(world.dir, "fsmonitor.marker"))],
				["filter.x.smudge", markerScript(join(world.dir, "smudge.sh"), join(world.dir, "smudge.marker"), "cat\n")],
				["gpg.program", fakeGpg(join(world.dir, "gpg.sh"), join(world.dir, "gpg.marker"))],
			] as const;
			for (const [key, value] of armed) {
				yield* GitFixture.git(world.checkout, ["config", key, value]);
				const before = yield* checkoutState(world);
				const failure = yield* Effect.flip(rebuildCheckout(job, plan(world)));
				assert.strictEqual(failure._tag, "MountGitError", key);
				if (failure._tag === "MountGitError") assert.strictEqual(failure.operation, "untrusted-config");
				assert.notInclude(failure.message, value, "a value is never printed");
				assert.deepStrictEqual(yield* checkoutState(world), before, `${key}: the checkout changed`);
				yield* GitFixture.git(world.checkout, ["config", "--unset", key]);
			}
			assert.notInclude(markersIn(world.dir), "fsmonitor.marker");
			assert.notInclude(markersIn(world.dir), "smudge.marker");
			assert.notInclude(markersIn(world.dir), "gpg.marker");
			assert.deepStrictEqual(markersIn(hooks), []);

			// With the config clean again the same rebuild goes through, the filter's attribute still selected: no hook ran.
			const result = yield* rebuildCheckout(job, plan(world));
			assert.isTrue(result.onFollowed);
			assert.deepStrictEqual(markersIn(hooks), []);
		}),
	);

	it.effect("the checkout's config is checked before any other git call runs in it", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld();
			const closed = yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nWithdrawn.") });
			yield* world.write("beta/idea.md", NOTE("\n\nBeta mine."));
			const job = yield* jobFor(world);
			// A value the allow-list refuses (an interactive rebase opens the repository's editor). The kit's untrusted mode
			// refuses it too at its first wrapped call, so this pins that no read runs before a refusal, by either wall.
			yield* GitFixture.git(world.checkout, ["config", "pull.rebase", "interactive"]);
			const withdraw = Option.some({ entry: closed, patchPath: patchPathFor(job.gitDir, closed) });
			const own = (spawns: ReadonlyArray<GitSpawn>) =>
				spawns.filter((spawn) => !spawn.child).map((spawn) => subcommand(spawn));
			// The control: the allow-list check alone, which is all that may run before the refusal.
			const [, alone] = yield* GitFixture.recordSpawns(Effect.exit(assertAllowed(job)));
			assert.include(own(alone), "config", "control: the check lists the checkout's config");
			const [exit, spawns] = yield* GitFixture.recordSpawns(
				Effect.exit(rebuildCheckout(job, plan(world, { withdraw }))),
			);
			assert.isTrue(exit._tag === "Failure", "refused");
			// The recorder reports processes in the order they ended, which can vary: compare them as a sorted list.
			assert.deepStrictEqual([...own(spawns)].sort(), [...own(alone)].sort());
			assert.isFalse(existsSync(patchPathFor(job.gitDir, closed)), "the withdraw patch was not written");
		}),
	);
});
