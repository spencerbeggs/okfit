// rebuildCheckout builds a checkout's new state to the side (the fetched base, the remaining entries as local
// commits) and switches the checkout to it in one step, then carries the marked entry and the unsubmitted edits back
// as working changes. Everything before the switch touches only the side tree and the git directory.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { assert, layer } from "@effect/vitest";
import { Git, GitCommandError } from "@effected/git";
import { GitFixture } from "@effected/git/testing";
import { Effect, Option } from "effect";
import type { CheckoutPlan } from "../../src/settle/checkout.js";
import { patchPathFor, rebuildCheckout } from "../../src/settle/checkout.js";
import type { InFlightEntry } from "../../src/submit/index.js";
import type { SettleWorld } from "../utils/settleWorld.js";
import {
	LONG,
	checkoutState,
	entryOf,
	jobFor,
	localEntry,
	readIn,
	settleLeftovers,
	subcommandOf,
	workingEntry,
} from "../utils/settleWorld.js";
import { NOTE, makeWorld, seedKnowledge, submitPlatform, upstreamAdds } from "../utils/submitWorld.js";

const plan = (over: Partial<CheckoutPlan> = {}): CheckoutPlan => ({
	keep: [],
	marked: Option.none(),
	withdraw: Option.none(),
	...over,
});

const git = (world: SettleWorld, args: ReadonlyArray<string>) =>
	GitFixture.git(world.checkout, [...args]).pipe(Effect.map((out) => out.trim()));

const branchOf = (world: SettleWorld) => git(world, ["rev-parse", "--abbrev-ref", "HEAD"]);
const headOf = (world: SettleWorld) => git(world, ["rev-parse", "HEAD"]);
const hasLocal = (world: SettleWorld) =>
	git(world, ["for-each-ref", "--format=%(refname)", "refs/heads/okf/local"]).pipe(Effect.map((out) => out !== ""));
/** What the index holds beyond `HEAD`: nothing staged once the rebuild is done. */
const staged = (world: SettleWorld) => git(world, ["diff", "--cached", "--name-only"]);

const clean = (world: SettleWorld) =>
	Effect.gen(function* () {
		assert.deepStrictEqual(yield* settleLeftovers(world), { extraWorktrees: 0, refs: "" });
	});

/** A world with one submitted entry (`alpha/idea.md`) whose pull request merged upstream: the base holds it. */
const landed = Effect.gen(function* () {
	const world = yield* makeWorld();
	const merged = yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nMore.") });
	yield* upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nMore.") });
	return { world, merged };
});

layer(submitPlatform)("rebuildCheckout", (it) => {
	it.effect("Land, nothing left: on the followed branch at the base, okf/local deleted", () =>
		Effect.gen(function* () {
			const { world } = yield* landed;
			const job = yield* jobFor(world);
			const result = yield* rebuildCheckout(job, plan());
			assert.deepStrictEqual(result, {
				localCommits: [],
				conflicted: [],
				notCarried: [],
				overwrittenGenerated: [],
				onFollowed: true,
			});
			assert.strictEqual(yield* branchOf(world), "main");
			assert.strictEqual(yield* headOf(world), job.base);
			assert.isFalse(yield* hasLocal(world));
			assert.strictEqual(yield* git(world, ["status", "--porcelain"]), "");
			yield* clean(world);
		}),
	);

	it.effect("Land with unsubmitted edits that apply cleanly: carried byte for byte, nothing staged", () =>
		Effect.gen(function* () {
			const { world } = yield* landed;
			yield* world.write("beta/idea.md", NOTE("\n\nBeta mine."));
			yield* world.write("alpha/new.md", NOTE("\n\nNew."));
			yield* world.write("README.md", "outside every bundle\n");
			const job = yield* jobFor(world);
			const result = yield* rebuildCheckout(job, plan());
			assert.deepStrictEqual(result.conflicted, []);
			// No entry is left and no local commit: the followed branch, with the edits as working changes.
			assert.isTrue(result.onFollowed);
			assert.strictEqual(yield* branchOf(world), "main");
			assert.strictEqual(yield* headOf(world), job.base);
			assert.strictEqual(readIn(world, "beta/idea.md"), NOTE("\n\nBeta mine."));
			assert.strictEqual(readIn(world, "alpha/new.md"), NOTE("\n\nNew."));
			assert.strictEqual(readIn(world, "README.md"), "outside every bundle\n");
			assert.strictEqual(readIn(world, "alpha/idea.md"), NOTE("\n\nMore."));
			assert.strictEqual(yield* staged(world), "");
			yield* clean(world);
		}),
	);

	it.effect("Land with one keep entry: okf/local is the base plus one unsigned local commit holding it", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nMore.") }, 1);
			const keep = yield* localEntry(world, "fix-b", { "beta/idea.md": NOTE("\n\nBeta.") }, 2);
			yield* upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nMore.") });
			const job = yield* jobFor(world);
			const result = yield* rebuildCheckout(job, plan({ keep: [keep] }));
			assert.isFalse(result.onFollowed);
			assert.deepStrictEqual(result.notCarried, []);
			assert.strictEqual(result.localCommits.length, 1);
			const commit = result.localCommits[0]?.commit ?? "";
			assert.deepStrictEqual(result.localCommits, [{ topic: "fix-b", commit }]);
			assert.strictEqual(yield* branchOf(world), "okf/local");
			assert.strictEqual(yield* headOf(world), commit);
			assert.strictEqual(yield* git(world, ["rev-parse", `${commit}^1`]), job.base);
			assert.include(yield* git(world, ["show", `${commit}:beta/idea.md`]), "Beta.");
			assert.notInclude(yield* git(world, ["cat-file", "commit", commit]), "gpgsig", "unsigned");
			assert.include(yield* git(world, ["log", "-1", "--format=%B", commit]), "Okfit-Topic: fix-b");
			assert.strictEqual(yield* git(world, ["status", "--porcelain"]), "");
			yield* clean(world);
		}),
	);

	it.effect("Land where an unsubmitted edit clashes with the new base: markers there, the other edits intact", () =>
		Effect.gen(function* () {
			const { world } = yield* landed;
			yield* upstreamAdds(world, { "beta/idea.md": NOTE("\n\nBeta upstream.") });
			yield* world.write("beta/idea.md", NOTE("\n\nBeta mine."));
			yield* world.write("alpha/new.md", NOTE("\n\nNew."));
			const job = yield* jobFor(world);
			const result = yield* rebuildCheckout(job, plan());
			assert.strictEqual(yield* headOf(world), job.base, "the checkout moved");
			assert.deepStrictEqual(result.conflicted, ["beta/idea.md"]);
			const beta = readIn(world, "beta/idea.md") ?? "";
			assert.match(beta, /^<<<<<<< /m);
			assert.include(beta, "Beta mine.");
			assert.include(beta, "Beta upstream.");
			assert.strictEqual(readIn(world, "alpha/new.md"), NOTE("\n\nNew."));
			assert.strictEqual(yield* staged(world), "", "the index holds HEAD again, no unmerged entry");
			yield* clean(world);
		}),
	);

	it.effect("an untracked file the new tree also tracks: both sides kept as markers", () =>
		Effect.gen(function* () {
			const { world } = yield* landed;
			yield* upstreamAdds(world, { "alpha/new.md": NOTE("\n\nTheirs.") });
			yield* world.write("alpha/new.md", NOTE("\n\nMine."));
			const result = yield* rebuildCheckout(yield* jobFor(world), plan());
			assert.deepStrictEqual(result.conflicted, ["alpha/new.md"]);
			const text = readIn(world, "alpha/new.md") ?? "";
			assert.match(text, /^<<<<<<< /m);
			assert.include(text, "Mine.");
			assert.include(text, "Theirs.");
		}),
	);

	it.effect("an unsubmitted edit to a generated index.md is not carried and is named", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* seedKnowledge(world, { "alpha/index.md": "# alpha\n" });
			yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nMore.") });
			yield* upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nMore."), "alpha/index.md": "# alpha upstream\n" });
			yield* world.write("alpha/index.md", "# alpha by hand\n");
			const result = yield* rebuildCheckout(yield* jobFor(world), plan());
			assert.deepStrictEqual(result.overwrittenGenerated, ["alpha/index.md"]);
			assert.deepStrictEqual(result.conflicted, []);
			assert.strictEqual(readIn(world, "alpha/index.md"), "# alpha upstream\n");
		}),
	);

	it.effect("Resolve: the marked entry's edits are working changes, the clash holds markers, no local commit", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld();
			const marked = yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nMine.") });
			yield* upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nTheirs.") });
			const job = yield* jobFor(world);
			const result = yield* rebuildCheckout(job, plan({ marked: Option.some(marked) }));
			assert.deepStrictEqual(result.localCommits, []);
			assert.deepStrictEqual(result.conflicted, ["alpha/idea.md"]);
			// The entry stays in flight, so the checkout stays on okf/local, now at the base.
			assert.isFalse(result.onFollowed);
			assert.strictEqual(yield* branchOf(world), "okf/local");
			assert.strictEqual(yield* headOf(world), job.base);
			const text = readIn(world, "alpha/idea.md") ?? "";
			assert.match(text, /^<<<<<<< /m);
			assert.include(text, "Mine.");
			assert.include(text, "Theirs.");
			assert.strictEqual(yield* staged(world), "");
			yield* clean(world);
		}),
	);

	it.effect("Resolve: a later unsubmitted edit to the marked entry's file is applied on top of it", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* seedKnowledge(world, { "alpha/long.md": LONG() });
			const marked = yield* localEntry(world, "fix-a", { "alpha/long.md": LONG({ 2: "Mine two." }) });
			yield* world.write("alpha/long.md", LONG({ 2: "Mine two.", 11: "Later eleven." }));
			yield* upstreamAdds(world, { "alpha/long.md": LONG({ 6: "Theirs six." }) });
			const result = yield* rebuildCheckout(yield* jobFor(world), plan({ marked: Option.some(marked) }));
			assert.deepStrictEqual(result.conflicted, []);
			assert.strictEqual(
				readIn(world, "alpha/long.md"),
				LONG({ 2: "Mine two.", 6: "Theirs six.", 11: "Later eleven." }),
			);
		}),
	);

	it.effect("Resolve: a later edit to a file still conflicted is saved under okfit-settle and listed", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* seedKnowledge(world, { "alpha/long.md": LONG() });
			const marked = yield* localEntry(world, "fix-a", { "alpha/long.md": LONG({ 2: "Mine two." }) });
			yield* world.write("alpha/long.md", LONG({ 2: "Mine two.", 11: "Later eleven." }));
			yield* upstreamAdds(world, { "alpha/long.md": LONG({ 2: "Theirs two." }) });
			const job = yield* jobFor(world);
			const result = yield* rebuildCheckout(job, plan({ marked: Option.some(marked) }));
			assert.deepStrictEqual(result.conflicted, ["alpha/long.md"]);
			const text = readIn(world, "alpha/long.md") ?? "";
			assert.match(text, /^<<<<<<< /m);
			const dir = join(job.gitDir, "okfit-settle");
			const saved = execFileSync("ls", [dir], { encoding: "utf8" })
				.split("\n")
				.filter((name) => name !== "");
			assert.strictEqual(saved.length, 1, JSON.stringify(saved));
			assert.include(readFileSync(join(dir, saved[0] ?? ""), "utf8"), "Later eleven.");
			assert.strictEqual(yield* staged(world), "");
		}),
	);

	it.effect("Resolve of an entry with no local commit: its edits are working changes already, applied once", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld();
			const marked = yield* workingEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nMine.") });
			yield* upstreamAdds(world, { "beta/idea.md": NOTE("\n\nBeta upstream.") });
			const result = yield* rebuildCheckout(yield* jobFor(world), plan({ marked: Option.some(marked) }));
			assert.deepStrictEqual(result.conflicted, []);
			assert.strictEqual(readIn(world, "alpha/idea.md"), NOTE("\n\nMine."));
			assert.strictEqual(readIn(world, "beta/idea.md"), NOTE("\n\nBeta upstream."));
		}),
	);

	it.effect("Resolve of a conflicting entry with no local commit: markers from its working edits, nothing saved", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld();
			const marked = yield* workingEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nMine.") });
			yield* upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nTheirs.") });
			const job = yield* jobFor(world);
			const result = yield* rebuildCheckout(job, plan({ marked: Option.some(marked) }));
			assert.deepStrictEqual(result.conflicted, ["alpha/idea.md"]);
			const text = readIn(world, "alpha/idea.md") ?? "";
			assert.match(text, /^<<<<<<< /m);
			assert.include(text, "Mine.");
			// Its change was applied once, from the working edits: no second copy failed and was saved.
			const dir = join(job.gitDir, "okfit-settle");
			assert.deepStrictEqual(existsSync(dir) ? execFileSync("ls", [dir], { encoding: "utf8" }) : "", "");
		}),
	);

	it.effect("a base that names a tag, not a commit, is refused before anything moves", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nMore.") });
			yield* upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nMore.") });
			const job = yield* jobFor(world);
			yield* GitFixture.git(world.checkout, ["tag", "-a", "-m", "a tag", "planted", job.base]);
			const tag = yield* git(world, ["rev-parse", "refs/tags/planted"]);
			assert.notStrictEqual(tag, job.base, "control: the tag is an object of its own");
			const before = yield* checkoutState(world);
			const error = yield* Effect.flip(rebuildCheckout({ ...job, base: tag }, plan()));
			assert.strictEqual(error._tag, "CheckoutNotBuilt");
			assert.deepStrictEqual(yield* checkoutState(world), before);
			yield* clean(world);
		}),
	);

	it.effect("Withdraw: the patch is written and reproduces the change; the checkout drops it, keeps the rest", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld();
			const closed = yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nWithdrawn.") });
			yield* world.write("beta/idea.md", NOTE("\n\nBeta mine."));
			const job = yield* jobFor(world);
			const patchPath = patchPathFor(job.gitDir, closed);
			const result = yield* rebuildCheckout(job, plan({ withdraw: Option.some({ entry: closed, patchPath }) }));
			assert.isTrue(result.onFollowed);
			assert.deepStrictEqual(result.conflicted, []);
			assert.strictEqual(readIn(world, "alpha/idea.md"), NOTE(""), "the withdrawn change is gone");
			assert.strictEqual(readIn(world, "beta/idea.md"), NOTE("\n\nBeta mine."));
			// The saved patch applies onto the base and gives back the entry's edit.
			const probe = join(world.dir, "probe");
			yield* GitFixture.git(world.dir, ["clone", "-q", world.remote.path, probe]);
			yield* GitFixture.git(probe, ["checkout", "-q", "--detach", job.base]);
			yield* GitFixture.git(probe, ["apply", patchPath]);
			assert.strictEqual(readFileSync(join(probe, "alpha/idea.md"), "utf8"), NOTE("\n\nWithdrawn."));
			yield* clean(world);
		}),
	);

	it.effect("Withdraw: a later unsubmitted edit on the withdrawn file is applied three-way onto the new state", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* seedKnowledge(world, { "alpha/long.md": LONG() });
			const closed = yield* localEntry(world, "fix-a", { "alpha/long.md": LONG({ 2: "Withdrawn two." }) });
			yield* world.write("alpha/long.md", LONG({ 2: "Withdrawn two.", 11: "Later eleven." }));
			const job = yield* jobFor(world);
			const patchPath = patchPathFor(job.gitDir, closed);
			const result = yield* rebuildCheckout(job, plan({ withdraw: Option.some({ entry: closed, patchPath }) }));
			assert.deepStrictEqual(result.conflicted, []);
			assert.strictEqual(readIn(world, "alpha/long.md"), LONG({ 11: "Later eleven." }));
		}),
	);

	it.effect("Withdraw when okfit-settle cannot be made (a file is there): CheckoutNotBuilt, checkout identical", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld();
			const closed = yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nWithdrawn.") });
			yield* world.write("beta/idea.md", NOTE("\n\nBeta mine."));
			const job = yield* jobFor(world);
			writeFileSync(join(job.gitDir, "okfit-settle"), "in the way\n");
			const before = yield* checkoutState(world);
			const patchPath = patchPathFor(job.gitDir, closed);
			const error = yield* Effect.flip(
				rebuildCheckout(job, plan({ withdraw: Option.some({ entry: closed, patchPath }) })),
			);
			assert.strictEqual(error._tag, "CheckoutNotBuilt");
			assert.notInclude(error.message, world.checkout, "no absolute checkout path");
			assert.deepStrictEqual(yield* checkoutState(world), before);
			yield* clean(world);
		}),
	);

	it.effect("Withdraw when okfit-settle is a link: CheckoutNotBuilt, nothing written behind it", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld();
			const closed = yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nWithdrawn.") });
			const job = yield* jobFor(world);
			const outside = join(world.dir, "outside");
			mkdirSync(outside);
			symlinkSync(outside, join(job.gitDir, "okfit-settle"));
			const before = yield* checkoutState(world);
			const patchPath = patchPathFor(job.gitDir, closed);
			const error = yield* Effect.flip(
				rebuildCheckout(job, plan({ withdraw: Option.some({ entry: closed, patchPath }) })),
			);
			assert.strictEqual(error._tag, "CheckoutNotBuilt");
			assert.deepStrictEqual(execFileSync("ls", [outside], { encoding: "utf8" }), "");
			assert.deepStrictEqual(yield* checkoutState(world), before);
		}),
	);

	it.effect(
		"Withdraw of an entry with no local commit: the patch is the pushed commit's, the work tree unchanged",
		() =>
			Effect.gen(function* () {
				const world = yield* makeWorld();
				const closed = yield* workingEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nWorking.") });
				yield* world.write("beta/idea.md", NOTE("\n\nBeta mine."));
				const job = yield* jobFor(world);
				const patchPath = patchPathFor(job.gitDir, closed);
				const result = yield* rebuildCheckout(job, plan({ withdraw: Option.some({ entry: closed, patchPath }) }));
				assert.deepStrictEqual(result.conflicted, []);
				assert.include(readFileSync(patchPath, "utf8"), "Working.");
				assert.strictEqual(readIn(world, "alpha/idea.md"), NOTE("\n\nWorking."));
				assert.strictEqual(readIn(world, "beta/idea.md"), NOTE("\n\nBeta mine."));
			}),
	);

	it.effect("a keep entry that does not apply is notCarried and not committed; the move still completes", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nMore.") }, 1);
			const keep = yield* localEntry(world, "fix-b", { "beta/idea.md": NOTE("\n\nBeta mine.") }, 2);
			yield* upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nMore."), "beta/idea.md": NOTE("\n\nBeta theirs.") });
			const job = yield* jobFor(world);
			const result = yield* rebuildCheckout(job, plan({ keep: [keep] }));
			assert.deepStrictEqual(result.notCarried, ["fix-b"]);
			assert.deepStrictEqual(result.localCommits, []);
			assert.strictEqual(yield* headOf(world), job.base);
			assert.strictEqual(readIn(world, "beta/idea.md"), NOTE("\n\nBeta theirs."));
			yield* clean(world);
		}),
	);

	it.effect("a fault on the switch: CheckoutNotBuilt, the checkout byte-identical, no stray ref or worktree", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nMore.") }, 1);
			const keep = yield* localEntry(world, "fix-b", { "beta/idea.md": NOTE("\n\nBeta.") }, 2);
			yield* upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nMore.") });
			yield* world.write("alpha/new.md", NOTE("\n\nNew."));
			const job = yield* jobFor(world);
			const before = yield* checkoutState(world);
			let asked = 0;
			const error = yield* Effect.flip(
				rebuildCheckout(job, plan({ keep: [keep] })).pipe(
					Effect.updateService(Git, (real) => ({
						...real,
						checkout: (cwd, ref) =>
							Effect.suspend(() => {
								asked++;
								return Effect.fail(
									GitCommandError.make({
										kind: "failed",
										args: ["checkout", ref],
										cwd,
										exitCode: 1,
										stderr: "fault\n",
									}),
								);
							}),
					})),
				),
			);
			assert.strictEqual(asked, 1, "the switch was reached");
			assert.strictEqual(error._tag, "CheckoutNotBuilt");
			assert.deepStrictEqual(yield* checkoutState(world), before);
			yield* clean(world);
		}),
	);

	it.effect("a run that stops right after the switch still has every unsubmitted edit saved", () =>
		Effect.gen(function* () {
			const { world } = yield* landed;
			yield* world.write("beta/idea.md", NOTE("\n\nBeta mine."));
			const job = yield* jobFor(world);
			const exit = yield* Effect.exit(
				rebuildCheckout(job, plan()).pipe(
					Effect.updateService(Git, (real) => ({
						...real,
						apply: (cwd, patch, options) => (cwd === job.dir ? Effect.die("stopped") : real.apply(cwd, patch, options)),
					})),
				),
			);
			assert.strictEqual(exit._tag, "Failure");
			assert.strictEqual(yield* headOf(world), job.base, "the switch happened");
			assert.notInclude(readIn(world, "beta/idea.md") ?? "", "Beta mine.", "the switch reset the edit");
			const dir = join(job.gitDir, "okfit-settle");
			const saved = execFileSync("ls", [dir], { encoding: "utf8" })
				.split("\n")
				.filter((name) => name !== "");
			assert.strictEqual(saved.length, 1, JSON.stringify(saved));
			// The backup applies onto the new state and gives the edit back.
			yield* GitFixture.git(world.checkout, ["apply", "--3way", join(dir, saved[0] ?? "")]);
			assert.strictEqual(readIn(world, "beta/idea.md"), NOTE("\n\nBeta mine."));
		}),
	);

	it.effect("with every edit applied, no backup is left behind", () =>
		Effect.gen(function* () {
			const { world } = yield* landed;
			yield* world.write("beta/idea.md", NOTE("\n\nBeta mine."));
			const job = yield* jobFor(world);
			yield* rebuildCheckout(job, plan());
			const dir = join(job.gitDir, "okfit-settle");
			assert.isTrue(existsSync(dir), "control: the backup's directory was made");
			assert.strictEqual(execFileSync("ls", [dir], { encoding: "utf8" }), "");
		}),
	);

	it.effect("an edit made while the side tree is built stops the switch: CheckoutNotBuilt, the edit kept", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nMore.") }, 1);
			const keep = yield* localEntry(world, "fix-b", { "beta/idea.md": NOTE("\n\nBeta.") }, 2);
			yield* upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nMore.") });
			yield* world.write("alpha/new.md", NOTE("\n\nNew."));
			const job = yield* jobFor(world);
			const head = yield* headOf(world);
			const error = yield* Effect.flip(
				rebuildCheckout(job, plan({ keep: [keep] })).pipe(
					Effect.updateService(Git, (real) => ({
						...real,
						commit: (cwd, message, options) =>
							real
								.commit(cwd, message, options)
								.pipe(Effect.tap(() => world.write("alpha/new.md", NOTE("\n\nNewer.")))),
					})),
				),
			);
			assert.strictEqual(error._tag, "CheckoutNotBuilt");
			assert.strictEqual(yield* headOf(world), head);
			assert.strictEqual(readIn(world, "alpha/new.md"), NOTE("\n\nNewer."));
			yield* clean(world);
		}),
	);

	it.effect("an ignored file where the new tree puts a file: CheckoutNotBuilt, nothing moved", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* seedKnowledge(world, { ".gitignore": "alpha/secret.md\n" });
			yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nMore.") });
			yield* upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nMore."), "alpha/secret.md": "tracked upstream\n" });
			yield* world.write("alpha/secret.md", "mine, ignored\n");
			const job = yield* jobFor(world);
			const before = yield* checkoutState(world);
			const error = yield* Effect.flip(rebuildCheckout(job, plan()));
			assert.strictEqual(error._tag, "CheckoutNotBuilt");
			assert.include(error.message, "alpha/secret.md");
			assert.deepStrictEqual(yield* checkoutState(world), before);
			assert.strictEqual(readIn(world, "alpha/secret.md"), "mine, ignored\n");
		}),
	);

	it.effect("a local followed branch holding commits beyond the base is never reset: CheckoutNotBuilt", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* GitFixture.git(world.checkout, [
				"-c",
				"user.name=t",
				"-c",
				"user.email=t@t",
				"commit",
				"-q",
				"--allow-empty",
				"-m",
				"a commit of the person's own on main",
			]);
			const own = yield* headOf(world);
			yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nMore.") });
			yield* upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nMore.") });
			const job = yield* jobFor(world);
			const before = yield* checkoutState(world);
			const error = yield* Effect.flip(rebuildCheckout(job, plan()));
			assert.strictEqual(error._tag, "CheckoutNotBuilt");
			assert.deepStrictEqual(yield* checkoutState(world), before);
			assert.strictEqual(yield* git(world, ["rev-parse", "refs/heads/main"]), own);
		}),
	);

	it.effect("rebuildCheckout makes no network call", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nMore.") }, 1);
			const keep = yield* localEntry(world, "fix-b", { "beta/idea.md": NOTE("\n\nBeta.") }, 2);
			const closed = yield* workingEntry(world, "fix-c", { "alpha/c.md": NOTE("\n\nC.") }, 3);
			yield* upstreamAdds(world, { "alpha/idea.md": NOTE("\n\nMore.") });
			const job = yield* jobFor(world);
			const patchPath = patchPathFor(job.gitDir, closed);
			const [, spawns] = yield* GitFixture.recordSpawns(
				rebuildCheckout(job, plan({ keep: [keep], withdraw: Option.some({ entry: closed, patchPath }) })),
			);
			const network = new Set(["fetch", "ls-remote", "push", "pull", "clone"]);
			const own = spawns.filter((spawn) => !spawn.child);
			assert.isAbove(own.length, 0, "control: the recorder saw the rebuild's spawns");
			assert.deepStrictEqual(
				own.map((spawn) => subcommandOf(spawn.argv)).filter((name) => name !== undefined && network.has(name)),
				[],
			);
		}),
	);

	it.effect("a hostile entry is refused before anything runs", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld();
			const good = yield* localEntry(world, "fix-a", { "alpha/idea.md": NOTE("\n\nMore.") });
			const job = yield* jobFor(world);
			const before = yield* checkoutState(world);
			const hostile: ReadonlyArray<InFlightEntry> = [
				{ ...good, localCommit: "HEAD~1" },
				{ ...good, topic: "../../escape" },
				{ ...good, branch: "main" },
			];
			for (const entry of hostile) {
				const error = yield* Effect.flip(rebuildCheckout(job, plan({ keep: [entry] })));
				assert.strictEqual(error._tag, "MountGitError", JSON.stringify(entry));
			}
			const mismatched = yield* Effect.flip(
				rebuildCheckout(
					job,
					plan({ withdraw: Option.some({ entry: good, patchPath: join(world.dir, "elsewhere.patch") }) }),
				),
			);
			assert.strictEqual(mismatched._tag, "MountGitError");
			assert.isFalse(existsSync(join(world.dir, "elsewhere.patch")));
			assert.deepStrictEqual(yield* checkoutState(world), before);
		}),
	);
});

layer(submitPlatform)("patchPathFor", (it) => {
	it.effect("stays inside the git directory for a 60-character topic", () =>
		Effect.sync(() => {
			const topic = "a".repeat(60);
			const gitDir = "/work/kb/.git";
			const file = patchPathFor(gitDir, entryOf(topic, "", [], 7));
			assert.strictEqual(file, `/work/kb/.git/okfit-settle/${topic}-7.patch`);
			assert.isFalse(relative(gitDir, file).startsWith(".."));
		}),
	);

	it.effect("a name that is not a topic never reaches the path", () =>
		Effect.sync(() => {
			const file = patchPathFor("/work/kb/.git", entryOf("../../x", "", [], 7));
			assert.isFalse(relative("/work/kb/.git/okfit-settle", file).startsWith(".."));
			assert.notInclude(file, "..");
		}),
	);
});
