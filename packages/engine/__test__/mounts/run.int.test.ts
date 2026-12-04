/**
 * @module-tag int
 */

// The checkout programs over the REAL plumbing and real git: temp directories outside the repository, the kit's
// `GitFixture` environment, local bare remotes reached through a network-looking address and the user-scope rewrite
// (`utils/network.ts`), no network. Each checkout declares its `repo` as `owner/name` (the identity) and that address in
// the `url` key, exactly as a consumer would.

import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { assert, layer } from "@effect/vitest";
import { bundlesEnvelope, inspectCheckouts, mountCheckouts, updateCheckouts } from "@okfit/engine";
import { Effect, FileSystem, Option } from "effect";
import { PlumbingLive, fingerprint, makeWorld } from "../utils/mounts.js";
import { networkUrl } from "../utils/network.js";
import { gitOut, makeRemote } from "../utils/remotes.js";
import { setAt, writeTree } from "../utils/set.js";

const bundleFiles = (name: string) => ({
	[`${name}/okfit.toml`]: "",
	[`${name}/index.md`]: `# ${name}\n`,
});

const checkoutToml = (name: string, path: string, extra: string) =>
	`[checkouts.${name}]\nrepo = "o/${name}"\npath = "${path}"\n${extra}\n`;

const failure = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.flip(effect);

layer(PlumbingLive)("checkouts over real git", (it) => {
	it.effect("mounts a submodule and a clone from missing; resolving again sees their bundles present", () =>
		Effect.gen(function* () {
			const w = yield* makeWorld;
			const subRemote = yield* makeRemote(w.dir, bundleFiles("sub-docs"), { name: "subremote" });
			const cloneRemote = yield* makeRemote(w.dir, bundleFiles("clone-docs"), { name: "cloneremote" });
			yield* writeTree(w.superRoot, {
				"okfit.toml":
					checkoutToml(
						"subc",
						"vendor/subc",
						`kind = "submodule"\nbundles = ["sub-docs"]\nurl = "${networkUrl(subRemote.url)}"`,
					) +
					checkoutToml(
						"clonec",
						"vendor/clonec",
						`kind = "clone"\nbundles = ["clone-docs"]\nurl = "${networkUrl(cloneRemote.url)}"`,
					),
			});
			const before = yield* setAt(w.superRoot);
			assert.deepStrictEqual(
				before.bundles.map((b) => [b.name, b.state]),
				[
					["sub-docs", "not-mounted"],
					["clone-docs", "not-mounted"],
				],
			);
			const set = before;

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
			const listed = yield* inspectCheckouts(after, { fetch: false, names: [] });
			assert.deepStrictEqual(
				listed.map((r) => [r.name, r.state, r.bundles.map((b) => b.state)]),
				[
					["subc", "present", ["present"]],
					["clonec", "present", ["present"]],
				],
			);
			// Nothing to move: update leaves both where they are.
			const updated = yield* updateCheckouts(after, {
				names: [],
			});
			assert.deepStrictEqual(
				updated.map((r) => Option.getOrUndefined(r.action)),
				["unchanged", "unchanged"],
			);
		}),
	);

	for (const kind of ["clone", "submodule"] as const) {
		it.effect(`a ${kind} declared by its local file:// url is skipped local-config before anything is written`, () =>
			Effect.gen(function* () {
				const w = yield* makeWorld;
				const remote = yield* makeRemote(w.dir, bundleFiles("local-docs"), { name: "localremote" });
				yield* writeTree(w.superRoot, {
					"okfit.toml": checkoutToml(
						"localc",
						"vendor/localc",
						`kind = "${kind}"\nbundles = ["local-docs"]\nurl = "${remote.url}"`,
					),
				});
				const before = gitOut(w.superRoot, ["status", "--porcelain", "--untracked-files=all"]);
				const exclude = join(w.superRoot, ".git", "info", "exclude");
				const excludeBefore = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
				// The checkout would name the local address as its origin, which the kit's untrusted mode refuses: the skip
				// comes before the clone or the submodule add, so nothing lands anywhere.
				const mounted = yield* mountCheckouts(yield* setAt(w.superRoot), { names: [] });
				assert.deepStrictEqual(
					mounted.map((r) => [
						Option.getOrUndefined(r.action),
						Option.getOrUndefined(r.reason),
						Option.isNone(r.error),
					]),
					[["skipped", "local-config", true]],
					"a skip, never an error",
				);
				assert.include(
					Option.getOrElse(mounted[0]?.detail ?? Option.none<string>(), () => ""),
					"remote.origin.url",
				);
				assert.isFalse(existsSync(join(w.superRoot, "vendor", "localc")), "nothing was cloned");
				assert.isFalse(existsSync(join(w.superRoot, ".git", "modules", "localc")), "no module directory");
				assert.isFalse(existsSync(join(w.superRoot, ".gitmodules")), "nothing registered");
				assert.strictEqual(gitOut(w.superRoot, ["status", "--porcelain", "--untracked-files=all"]), before);
				assert.strictEqual(existsSync(exclude) ? readFileSync(exclude, "utf8") : "", excludeBefore);
			}),
		);
	}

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
				yield* writeTree(w.superRoot, {
					"okfit.toml": checkoutToml("subc", path, `kind = "submodule"\nurl = "${networkUrl(remote.url)}"`),
				});
				const set = yield* setAt(w.superRoot);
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
			yield* writeTree(w.superRoot, {
				"okfit.toml": checkoutToml("clonec", "vendor/clonec", `kind = "clone"\nurl = "${networkUrl(remote.url)}"`),
			});
			const set = yield* setAt(w.superRoot);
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
				yield* writeTree(w.superRoot, {
					"okfit.toml": checkoutToml("clonec", "link/clonec", `kind = "clone"\nurl = "${networkUrl(remote.url)}"`),
				});
				const set = yield* setAt(w.superRoot);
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
					checkoutToml("badc", "vendor-file/badc", `kind = "clone"\nurl = "${networkUrl(good.url)}"`) +
					checkoutToml("goodc", "vendor/goodc", `kind = "clone"\nurl = "${networkUrl(good.url)}"`),
				// A regular file where the checkout's parent directory must go: git cannot create the path, a typed failure
				// that is not an access refusal.
				"vendor-file": "in the way\n",
			});
			const set = yield* setAt(w.superRoot);
			const reports = yield* mountCheckouts(set, { names: [] });
			assert.strictEqual(reports.length, 2);
			assert.isTrue(Option.isSome(reports[0]?.error ?? Option.none()));
			assert.deepStrictEqual(reports[1]?.action, Option.some("cloned"));
			assert.isTrue(existsSync(join(w.superRoot, "vendor", "goodc", ".git")));
		}),
	);

	it.effect("a credential in a url never reaches a report, whether the clone fails or is refused", () =>
		Effect.gen(function* () {
			const w = yield* makeWorld;
			// A loopback port nothing listens on: the connection is refused, no network beyond this machine.
			const port = yield* Effect.promise(
				() =>
					new Promise<number>((resolve, reject) => {
						const server = createServer();
						server.listen(0, "127.0.0.1", () => {
							const address = server.address();
							server.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0));
						});
						server.on("error", reject);
					}),
			);
			yield* writeTree(w.superRoot, {
				"okfit.toml": checkoutToml(
					"credc",
					"vendor/credc",
					`kind = "clone"\nurl = "http://user:s3cret-token@127.0.0.1:${port}/o/n.git"`,
				),
			});
			const set = yield* setAt(w.superRoot);
			const reports = yield* mountCheckouts(set, { names: [] });
			const envelope = bundlesEnvelope({
				okfitVersion: "0.0.0",
				command: "bundles mount",
				projectRoot: w.superRoot,
				checkouts: reports,
			});
			const text = JSON.stringify(envelope);
			assert.notInclude(text, "s3cret-token");
			assert.strictEqual(reports.length, 1);
			// Control: the run reported something about the failure (an error or an unavailable action), not silence.
			assert.isTrue(Option.isSome(reports[0]?.error ?? Option.none()) || reports[0]?.state === "unavailable");
			assert.strictEqual(reports[0]?.urlSet, true);
		}),
	);

	it.effect(
		"a deinitialised submodule with a leftover module directory is skipped as leftover-module, the run completes",
		() =>
			Effect.gen(function* () {
				const w = yield* makeWorld;
				const subRemote = yield* makeRemote(w.dir, bundleFiles("sub-docs"), { name: "subremote" });
				const cloneRemote = yield* makeRemote(w.dir, bundleFiles("clone-docs"), { name: "cloneremote" });
				yield* writeTree(w.superRoot, {
					"okfit.toml":
						checkoutToml("subc", "vendor/subc", `kind = "submodule"\nurl = "${networkUrl(subRemote.url)}"`) +
						checkoutToml("clonec", "vendor/clonec", `kind = "clone"\nurl = "${networkUrl(cloneRemote.url)}"`),
				});
				const first = yield* setAt(w.superRoot);
				yield* mountCheckouts(first, { names: ["subc"] });
				gitOut(w.superRoot, ["add", "okfit.toml"]);
				gitOut(w.superRoot, ["commit", "-q", "-m", "add the submodule"]);
				gitOut(w.superRoot, ["submodule", "deinit", "-f", "--", "vendor/subc"]);
				assert.isTrue(existsSync(join(w.superRoot, ".git", "modules", "subc")), "the module directory is left behind");
				const set = yield* setAt(w.superRoot);
				assert.strictEqual(set.checkouts.find((c) => c.name === "subc")?.state, "not-mounted");

				// The list asks the plumbing about a managed checkout that is not mounted, so it can say why mount will skip.
				const listed = yield* inspectCheckouts(set, { fetch: false, names: ["subc"] });
				assert.deepStrictEqual(listed[0]?.leftoverModule, Option.some(".git/modules/subc"));

				for (const run of [mountCheckouts, updateCheckouts]) {
					const reports = yield* run(set, { names: [] });
					const [sub, clone] = reports;
					assert.strictEqual(sub?.state, "missing");
					assert.deepStrictEqual(sub?.action, Option.some("skipped"));
					assert.deepStrictEqual(sub?.reason, Option.some("leftover-module"));
					assert.deepStrictEqual(sub?.leftoverModule, Option.some(".git/modules/subc"));
					assert.isTrue(Option.isNone(sub?.error ?? Option.none()));
					assert.strictEqual(reports.length, 2, "the other checkout was processed");
					assert.isTrue(Option.isNone(clone?.error ?? Option.none()));
					const envelope = bundlesEnvelope({
						okfitVersion: "0.0.0",
						command: "bundles mount",
						projectRoot: w.superRoot,
						checkouts: reports,
					});
					assert.strictEqual(envelope.exit_code, 0);
					assert.strictEqual(envelope.checkouts[0]?.leftover_module, ".git/modules/subc");
				}
				assert.isTrue(existsSync(join(w.superRoot, "vendor", "clonec", ".git")), "mount cloned the clone");
			}),
	);
});
