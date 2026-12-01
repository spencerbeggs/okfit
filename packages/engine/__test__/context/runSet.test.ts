import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { runContextSet } from "../../src/config/contextBundles.js";
import { withDir } from "../utils/git.js";
import { TestPlatform } from "../utils/platform.js";
import { setAt, writeTree } from "../utils/set.js";
import { own } from "../utils/setGraph.js";

const index = (description: string): string => `---\ndescription: ${description}\n---\n\n# Index\n`;

describe("runContextSet", () => {
	it.effect("context lists every declared bundle, not-mounted ones included", () =>
		withDir("okfit-setctx-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml":
						'[bundle]\npath = "okf"\n[bundles.aa]\npath = "aa"\n[bundles.gone]\npath = "gone"\n[bundles.bad]\npath = "bad"\n[bundles.out]\npath = "../elsewhere/out"\n',
					"okf/index.md": index("The project bundle."),
					"aa/okfit.toml": own(),
					"aa/index.md": index("Patterns for aa."),
					"bad/okfit.toml": "this is [not toml",
					"bad/index.md": index("Never read."),
				});
				const set = yield* setAt(dir);
				const out = yield* runContextSet({ set }).pipe(Effect.provide(TestPlatform));
				const byName = new Map(out.bundles.map((b) => [b.name, b]));
				assert.deepStrictEqual(
					out.bundles.map((b) => b.name),
					set.bundles.map((b) => b.name),
				);
				assert.deepStrictEqual(byName.get("aa"), {
					name: "aa",
					path: "aa",
					access: "read-write",
					state: "present",
					declaredIn: "project",
					description: "Patterns for aa.",
				});
				// a not-mounted bundle is listed, with its declared path and no description
				assert.strictEqual(byName.get("gone")?.state, "not-mounted");
				assert.strictEqual(byName.get("gone")?.path, "gone");
				assert.notProperty(byName.get("gone") ?? {}, "description");
				// an invalid bundle is listed and never read
				assert.strictEqual(byName.get("bad")?.state, "invalid");
				assert.notProperty(byName.get("bad") ?? {}, "description");
				// a bundle outside the project root is still named relative to it, never by an absolute path
				assert.strictEqual(byName.get("out")?.path, "../elsewhere/out");
				// the [bundle] bundle is listed beside the others
				assert.strictEqual(byName.get(set.bundles[0]?.name ?? "")?.description, "The project bundle.");
				// control: the not-mounted bundle really is in the set
				assert.isTrue(set.bundles.some((b) => b.name === "gone" && b.state === "not-mounted"));
			}),
		),
	);

	it.effect("a checkout's purpose reaches the bundles that sit in it", () =>
		withDir("okfit-setctx-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml":
						'[bundle]\npath = "okf"\n[checkouts.pat]\nrepo = "o/pat"\npath = "pat"\npurpose = "Shared patterns."\nbundles = ["kit"]\n',
					"okf/index.md": "# Index\n",
					"pat/kit/okfit.toml": own(),
					"pat/kit/index.md": "# Index\n",
				});
				const set = yield* setAt(dir);
				const out = yield* runContextSet({ set }).pipe(Effect.provide(TestPlatform));
				const found = out.bundles.find((b) => b.name === "kit");
				assert.strictEqual(found?.path, "pat/kit");
				assert.strictEqual(found?.purpose, "Shared patterns.");
				assert.notProperty(found ?? {}, "description");
			}),
		),
	);

	it.effect("each entry reports its own access and where it was declared", () =>
		withDir("okfit-setctx-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml":
						'[bundle]\npath = "okf"\n[checkouts.pat]\nrepo = "o/pat"\npath = "pat"\naccess = "read"\nbundles = ["kit"]\n',
					"okfit.local.toml": '[bundles.mine]\npath = "mine"\n',
					"okf/index.md": "# Index\n",
					"pat/kit/okfit.toml": own(),
					"pat/kit/index.md": "# Index\n",
					"mine/okfit.toml": own(),
					"mine/index.md": "# Index\n",
				});
				const set = yield* setAt(dir);
				const out = yield* runContextSet({ set }).pipe(Effect.provide(TestPlatform));
				const pick = (name: string) => {
					const found = out.bundles.find((b) => b.name === name);
					return found === undefined ? undefined : [found.access, found.declaredIn, found.state];
				};
				// from a read-only checkout, declared in the project file
				assert.deepStrictEqual(pick("kit"), ["read", "project", "present"]);
				// declared only in the local config
				assert.deepStrictEqual(pick("mine"), ["read-write", "local", "present"]);
				// the [bundle] bundle is always read-write
				assert.deepStrictEqual(pick(set.bundles[0]?.name ?? ""), ["read-write", "project", "present"]);
			}),
		),
	);
	it.effect("lists declared checkouts in declaration order with the resolver's own facts and runs no git", () =>
		withDir("okfit-setctx-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": [
						'[bundle]\npath = "okf"',
						'[checkouts.pat]\nrepo = "https://github.com/o/pat.git"\npath = "pat"\naccess = "read"\npurpose = "Shared patterns."\nlayout = "one dir per bundle"\nstart_here = "kit/index.md"\nbundles = ["kit"]',
						'[checkouts.gone]\nrepo = "o/gone"\npath = "gone"\nkind = "submodule"',
						'[checkouts.far]\nrepo = "o/far"\npath = "../far"\nkind = "path"',
						"",
					].join("\n\n"),
					"okf/index.md": "# Index\n",
					"pat/kit/okfit.toml": own(),
					"pat/kit/index.md": "# Index\n",
					"far/README.md": "x",
				});
				const set = yield* setAt(dir);
				const out = yield* runContextSet({ set }).pipe(Effect.provide(TestPlatform));
				assert.deepStrictEqual(
					out.checkouts.map((c) => c.name),
					["pat", "gone", "far"],
				);
				const [pat, gone, far] = out.checkouts;
				assert.deepStrictEqual(pat, {
					name: "pat",
					repo: set.checkouts[0]?.repo,
					path: "pat",
					kind: "path",
					managed: false,
					access: "read",
					state: "present",
					declaredIn: "project",
					purpose: "Shared patterns.",
					layout: "one dir per bundle",
					startHere: "kit/index.md",
					bundles: ["kit"],
				});
				const repo = set.checkouts[0]?.repo;
				assert.isDefined(repo, "control: repo is present");
				// The identity is `host/owner/name`, not a URL: compare it whole.
				assert.strictEqual(repo, "github.com/o/pat", "control: repo is the normalised identity");
				assert.strictEqual(gone?.state, "not-mounted");
				assert.isTrue(gone?.managed);
				assert.notProperty(gone ?? {}, "purpose");
				assert.notProperty(gone ?? {}, "bundles");
				// outside the project root: absolute, never a ../ path
				assert.strictEqual(far?.path, set.checkouts[2]?.path);
				assert.isTrue((far?.path ?? "").startsWith("/"));
			}),
		),
	);

	it.effect("a config with no checkouts lists none", () =>
		withDir("okfit-setctx-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, { "okfit.toml": '[bundle]\npath = "okf"\n', "okf/index.md": "# Index\n" });
				const set = yield* setAt(dir);
				const out = yield* runContextSet({ set }).pipe(Effect.provide(TestPlatform));
				assert.deepStrictEqual(out.checkouts, []);
			}),
		),
	);

	it.effect(
		"an invalid checkout (its path leaves another checkout by a link) is listed with its state, and a local one says so",
		() =>
			withDir("okfit-setctx-", (dir) =>
				Effect.gen(function* () {
					yield* writeTree(dir, {
						"okfit.toml":
							'[bundle]\npath = "okf"\n[checkouts.outer]\nrepo = "o/outer"\npath = "bundles/outer"\n[checkouts.inner]\nrepo = "o/inner"\npath = "bundles/outer/inner"\naccess = "read"\n',
						"okfit.local.toml": '[checkouts.mine]\nrepo = "o/mine"\npath = "mine"\nkind = "clone"\n',
						"okf/index.md": "# Index\n",
						"bundles/outer/README.md": "outer\n",
						"outside/okfit.toml": own(),
						"outside/index.md": "# Secret\n",
					});
					yield* Effect.promise(() => symlink("../../outside", join(dir, "bundles", "outer", "inner")));
					const set = yield* setAt(dir);
					const out = yield* runContextSet({ set }).pipe(Effect.provide(TestPlatform));
					const byName = new Map(out.checkouts.map((c) => [c.name, c]));
					assert.strictEqual(byName.get("inner")?.state, "invalid");
					assert.strictEqual(byName.get("inner")?.access, "read");
					assert.strictEqual(byName.get("outer")?.state, "present");
					assert.strictEqual(byName.get("mine")?.declaredIn, "local");
					assert.strictEqual(byName.get("mine")?.state, "not-mounted");
					assert.strictEqual(byName.get("mine")?.managed, true);
					assert.strictEqual(byName.get("outer")?.declaredIn, "project");
				}),
			),
	);
});
