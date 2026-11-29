// The checkout programs over the REAL plumbing and real git: temp directories outside the repository, the kit's
// `GitFixture` environment, local `file://` remotes, no network. A config cannot spell a `file://` repository, so each
// test declares a normalisable `owner/name` and gives the entry its remote as written (`repoRaw`), exactly what a front
// end that read a URL would carry.

import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, layer } from "@effect/vitest";
import type { BundleSet, CheckoutEntry } from "@okfit/engine";
import { inspectCheckouts, mountCheckouts, updateCheckouts } from "@okfit/engine";
import { Effect, FileSystem, Option } from "effect";
import { PlumbingLive, fingerprint, makeWorld } from "../utils/mounts.js";
import { gitOut, makeRemote } from "../utils/remotes.js";
import { setAt, writeTree } from "../utils/set.js";

const bundleFiles = (name: string) => ({
	[`${name}/okfit.toml`]: "",
	[`${name}/index.md`]: `# ${name}\n`,
});

const checkoutToml = (name: string, path: string, extra: string) =>
	`[checkouts.${name}]\nrepo = "o/${name}"\npath = "${path}"\n${extra}\n`;

/** The entry named `name`, pointed at `url` as the consumer wrote it. */
const withRemote = (set: BundleSet, urls: Readonly<Record<string, string>>): BundleSet => ({
	...set,
	checkouts: set.checkouts.map((entry): CheckoutEntry => {
		const url = urls[entry.name];
		return url === undefined ? entry : { ...entry, repoRaw: url };
	}),
});

const failure = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.flip(effect);

layer(PlumbingLive)("checkouts over real git", (it) => {
	it.effect("mounts a submodule and a local-file clone from missing; resolving again sees their bundles present", () =>
		Effect.gen(function* () {
			const w = yield* makeWorld;
			const subRemote = yield* makeRemote(w.dir, bundleFiles("sub-docs"), { name: "subremote" });
			const cloneRemote = yield* makeRemote(w.dir, bundleFiles("clone-docs"), { name: "cloneremote" });
			yield* writeTree(w.superRoot, {
				"okfit.toml":
					checkoutToml("subc", "vendor/subc", 'kind = "submodule"\nbundles = ["sub-docs"]') +
					checkoutToml("clonec", "vendor/clonec", 'kind = "clone"\nbundles = ["clone-docs"]'),
			});
			const before = yield* setAt(w.superRoot);
			assert.deepStrictEqual(
				before.bundles.map((b) => [b.name, b.state]),
				[
					["sub-docs", "not-mounted"],
					["clone-docs", "not-mounted"],
				],
			);
			const set = withRemote(before, { subc: subRemote.url, clonec: cloneRemote.url });

			const reports = yield* mountCheckouts(set, { names: [] });
			assert.deepStrictEqual(
				reports.map((r) => [r.name, r.state, r.action, Option.isNone(r.error)]),
				[
					["subc", "present", Option.some("added"), true],
					["clonec", "present", Option.some("cloned"), true],
				],
			);
			// The set passed in is stale and says so: its bundles are not re-resolved here.
			assert.deepStrictEqual(
				reports.flatMap((r) => r.bundles.map((b) => b.state)),
				["not-mounted", "not-mounted"],
			);
			const status = gitOut(w.superRoot, ["status", "--porcelain", "--untracked-files=all"]).split("\n").sort();
			assert.include(status, "A  .gitmodules");
			assert.include(status, "A  vendor/subc");
			assert.notInclude(status.join("\n"), "vendor/clonec", "the clone is excluded, not shown untracked");

			const after = yield* setAt(w.superRoot);
			assert.deepStrictEqual(
				after.bundles.map((b) => [b.name, b.state]),
				[
					["sub-docs", "present"],
					["clone-docs", "present"],
				],
			);
			const listed = yield* inspectCheckouts(withRemote(after, { subc: subRemote.url, clonec: cloneRemote.url }), {
				fetch: false,
				names: [],
			});
			assert.deepStrictEqual(
				listed.map((r) => [r.name, r.state, r.bundles.map((b) => b.state)]),
				[
					["subc", "present", ["present"]],
					["clonec", "present", ["present"]],
				],
			);
			// Nothing to move: update leaves both where they are.
			const updated = yield* updateCheckouts(withRemote(after, { subc: subRemote.url, clonec: cloneRemote.url }), {
				names: [],
			});
			assert.deepStrictEqual(
				updated.map((r) => Option.getOrUndefined(r.action)),
				["unchanged", "unchanged"],
			);
		}),
	);

	it.effect("a submodule outside the project root, or through a link that leaves it, writes nothing there", () =>
		Effect.gen(function* () {
			const w = yield* makeWorld;
			const outside = join(w.dir, "outside");
			mkdirSync(outside);
			gitOut(outside, ["init", "-q", "-b", "main"]);
			gitOut(outside, ["commit", "-q", "--allow-empty", "-m", "outside"]);
			writeFileSync(join(outside, "precious.md"), "keep\n");
			symlinkSync(outside, join(w.superRoot, "link"));
			const remote = yield* makeRemote(w.dir, bundleFiles("sub-docs"), { name: "r" });
			const before = fingerprint(outside);
			const headBefore = gitOut(w.superRoot, ["rev-parse", "HEAD"]);
			for (const path of ["../outside/sub", "link/sub"]) {
				yield* writeTree(w.superRoot, { "okfit.toml": checkoutToml("subc", path, 'kind = "submodule"') });
				const set = withRemote(yield* setAt(w.superRoot), { subc: remote.url });
				const error = yield* failure(mountCheckouts(set, { names: [] }));
				assert.strictEqual((error as { _tag: string })._tag, "BundleSetConfigError");
				assert.deepStrictEqual(fingerprint(outside), before, `${path}: the outside repository is byte-identical`);
				assert.isFalse(existsSync(join(outside, "sub")));
			}
			assert.strictEqual(gitOut(w.superRoot, ["rev-parse", "HEAD"]), headBefore);
			assert.isFalse(existsSync(join(w.superRoot, ".gitmodules")));
		}),
	);

	it.effect("a clone that is the project root or contains it is refused and leaves both untouched", () =>
		Effect.gen(function* () {
			const w = yield* makeWorld;
			const remote = yield* makeRemote(w.dir, bundleFiles("clone-docs"), { name: "r" });
			yield* writeTree(w.superRoot, { "okfit.toml": checkoutToml("clonec", "vendor/clonec", 'kind = "clone"') });
			const set = withRemote(yield* setAt(w.superRoot), { clonec: remote.url });
			const entry = set.checkouts[0];
			if (entry === undefined) return assert.fail("no checkout");
			const projectBefore = fingerprint(w.superRoot);
			const parentBefore = yield* Effect.sync(() => gitOut(w.superRoot, ["rev-parse", "HEAD"]));
			for (const real of [w.superRoot, w.dir]) {
				const error = yield* failure(mountCheckouts({ ...set, checkouts: [{ ...entry, real }] }, { names: [] }));
				assert.strictEqual((error as { _tag: string })._tag, "BundleSetConfigError");
			}
			assert.deepStrictEqual(fingerprint(w.superRoot), projectBefore);
			assert.strictEqual(gitOut(w.superRoot, ["rev-parse", "HEAD"]), parentBefore);
			assert.isFalse(existsSync(join(w.superRoot, "vendor")));
		}),
	);

	it.effect(
		"a clone below a consumer link that leaves the project lands where the resolver placed it, never beside the link",
		() =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const w = yield* makeWorld;
				const elsewhere = join(w.dir, "elsewhere");
				mkdirSync(elsewhere);
				symlinkSync(elsewhere, join(w.superRoot, "link"));
				const remote = yield* makeRemote(w.dir, bundleFiles("clone-docs"), { name: "r" });
				yield* writeTree(w.superRoot, { "okfit.toml": checkoutToml("clonec", "link/clonec", 'kind = "clone"') });
				const set = withRemote(yield* setAt(w.superRoot), { clonec: remote.url });
				const [report] = yield* mountCheckouts(set, { names: [] });
				assert.deepStrictEqual(report?.action, Option.some("cloned"));
				assert.isTrue(yield* fs.exists(join(elsewhere, "clonec", ".git")));
			}),
	);

	it.effect("one checkout failing does not stop the others", () =>
		Effect.gen(function* () {
			const w = yield* makeWorld;
			const good = yield* makeRemote(w.dir, bundleFiles("clone-docs"), { name: "good" });
			yield* writeTree(w.superRoot, {
				"okfit.toml":
					checkoutToml("badc", "vendor/badc", 'kind = "clone"') +
					checkoutToml("goodc", "vendor/goodc", 'kind = "clone"'),
			});
			// A control character in the URL: the plumbing refuses the spec before git runs.
			const set = withRemote(yield* setAt(w.superRoot), { badc: "https://h/o/n\u0001", goodc: good.url });
			const reports = yield* mountCheckouts(set, { names: [] });
			assert.strictEqual(reports.length, 2);
			assert.isTrue(Option.isSome(reports[0]?.error ?? Option.none()));
			assert.deepStrictEqual(reports[1]?.action, Option.some("cloned"));
			assert.isTrue(existsSync(join(w.superRoot, "vendor", "goodc", ".git")));
			assert.isFalse(existsSync(join(w.superRoot, "vendor", "badc")));
		}),
	);
});
