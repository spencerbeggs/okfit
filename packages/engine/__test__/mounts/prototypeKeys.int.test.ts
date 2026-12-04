/**
 * @module-tag int
 */

// A checkout named `constructor` or `prototype` is an ordinary checkout: declared in the project file, the local file
// or both, it lists, filters by name, mounts and updates over real git and `file://` remotes (no network).

import { assert, layer } from "@effect/vitest";
import { inspectCheckouts, mountCheckouts, updateCheckouts } from "@okfit/engine";
import { Effect, Option } from "effect";
import { PlumbingLive, makeWorld } from "../utils/mounts.js";
import { networkUrl } from "../utils/network.js";
import { gitOut, makeRemote } from "../utils/remotes.js";
import { setAt, writeTree } from "../utils/set.js";

const checkoutToml = (name: string, url: string, extra = "") =>
	`[checkouts.${name}]\nrepo = "o/${name}"\npath = "vendor/${name}"\nkind = "clone"\nurl = "${url}"\n${extra}\n`;

layer(PlumbingLive)("prototype-named checkouts over real git", (it) => {
	for (const name of ["constructor", "prototype"] as const) {
		for (const layout of ["project", "local", "both"] as const) {
			it.effect(`${name}: declared in the ${layout} config lists, filters, mounts and updates`, () =>
				Effect.gen(function* () {
					const w = yield* makeWorld;
					const remote = yield* makeRemote(
						w.dir,
						{ "index.md": "# docs\n", "okfit.toml": "" },
						{ name: `remote-${name}` },
					);
					const other = yield* makeRemote(
						w.dir,
						{ "index.md": "# other\n", "okfit.toml": "" },
						{ name: "remote-other" },
					);
					const files: Record<string, string> =
						layout === "project"
							? { "okfit.toml": checkoutToml(name, networkUrl(remote.url)) }
							: layout === "local"
								? {
										"okfit.toml": checkoutToml("other", networkUrl(other.url)),
										"okfit.local.toml": checkoutToml(name, networkUrl(remote.url)),
									}
								: {
										"okfit.toml":
											checkoutToml(name, networkUrl(remote.url)) + checkoutToml("other", networkUrl(other.url)),
										"okfit.local.toml": `[checkouts.${name}]\naccess = "read"\n`,
									};
					yield* writeTree(w.superRoot, files);
					const set = yield* setAt(w.superRoot);
					const entry = set.checkouts.find((c) => c.name === name);
					assert.strictEqual(entry?.declaredIn, layout === "local" ? "local" : "project");

					const listed = yield* inspectCheckouts(set, { fetch: false, names: [name] });
					assert.deepStrictEqual(
						listed.map((r) => [r.name, r.state]),
						[[name, "missing"]],
					);
					const mounted = yield* mountCheckouts(set, { names: [name] });
					assert.deepStrictEqual(
						mounted.map((r) => [r.name, r.state, Option.isNone(r.error)]),
						[[name, "present", true]],
					);
					assert.strictEqual(gitOut(`${w.superRoot}/vendor/${name}`, ["rev-parse", "--is-inside-work-tree"]), "true");

					yield* remote.push({ "later.md": "later\n" }, "add later");
					const updated = yield* updateCheckouts(yield* setAt(w.superRoot), { names: [name] });
					assert.deepStrictEqual(
						updated.map((r) => [r.name, Option.isNone(r.error)]),
						[[name, true]],
					);
					assert.isTrue(
						gitOut(`${w.superRoot}/vendor/${name}`, ["ls-files"]).split("\n").includes("later.md"),
						"the update fetched the new commit",
					);
				}),
			);
		}
	}
});
