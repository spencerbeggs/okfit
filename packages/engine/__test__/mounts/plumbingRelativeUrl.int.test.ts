/**
 * @module-tag int
 */

// A submodule registered with a RELATIVE url (`url = ../sub.git`) names the repository the superproject's own remote
// implies. okfit resolves it as git does before comparing it with the declared URL, so it is not a url-mismatch.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { assert, layer } from "@effect/vitest";
import type { MountOutcome, MountState } from "@okfit/engine";
import { MountPlumbing } from "@okfit/engine";
import { Effect, FileSystem, Option } from "effect";
import { PlumbingLive, submoduleSpec } from "../utils/mounts.js";
import { networkUrl } from "../utils/network.js";
import { gitOut, makeRemote } from "../utils/remotes.js";

type RepoState = Extract<MountState, { _tag: "Repository" }>;
const repo = (state: MountState): RepoState => {
	if (state._tag !== "Repository") throw new Error(`expected a Repository, got ${state._tag}`);
	return state;
};
const reasonOf = (outcome: MountOutcome): string | undefined => Option.getOrUndefined(outcome.reason);
const detailOf = (outcome: MountOutcome): string => Option.getOrElse(outcome.detail, () => "");

/** `super.git` and `sub.git` side by side; super registers `vendor/docs` as `../sub.git`; a fresh clone of super. */
const relativeWorld = (relative = "../sub.git") =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const dir = yield* fs
			.makeTempDirectoryScoped({ prefix: "okfit-rel-" })
			.pipe(Effect.flatMap((made) => fs.realPath(made)));
		const rel = join(dir, "rel");
		mkdirSync(rel);
		const sub = yield* makeRemote(rel, { "a/f.md": "a\n", "root.md": "r\n" }, { name: "sub" });
		const sup = yield* makeRemote(rel, { "readme.md": "super\n" }, { name: "super" });
		const work = join(dir, "work");
		gitOut(dir, ["clone", "-q", networkUrl(sup.url), work]);
		gitOut(work, ["submodule", "add", "-q", relative, "vendor/docs"]);
		gitOut(work, ["commit", "-q", "-m", "add docs"]);
		gitOut(work, ["push", "-q", "origin", "main"]);
		const consumer = join(dir, "consumer");
		gitOut(dir, ["clone", "-q", networkUrl(sup.url), consumer]);
		const spec = submoduleSpec(
			{ dir, remote: sub, superRoot: consumer },
			{ url: networkUrl(sub.url), superproject: consumer, path: join(consumer, "vendor", "docs") },
		);
		return { dir, sub, sup, consumer, spec };
	});

layer(PlumbingLive)("MountPlumbing: a relative url in .gitmodules", (it) => {
	it.effect("mounts a fresh clone, lists without a mismatch, and updates", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const { sub, spec } = yield* relativeWorld();
			assert.strictEqual(
				gitOut(spec.superproject, ["config", "-f", ".gitmodules", "submodule.vendor/docs.url"]),
				"../sub.git",
			);
			const mounted = yield* plumbing.mount(spec);
			assert.strictEqual(mounted.action, "initialized", `${reasonOf(mounted) ?? ""} ${detailOf(mounted)}`);
			assert.isTrue(Option.isNone(repo(mounted.state).urlMismatch));
			// The initialised copy: the superproject's config now holds the resolved url.
			const listed = repo(yield* plumbing.inspect(spec, { fetch: false }));
			assert.isTrue(Option.isNone(listed.urlMismatch), "the list says nothing of `wired to`");
			assert.strictEqual((yield* plumbing.mount(spec)).action, "unchanged");
			yield* sub.push({ "a/new.md": "n\n" }, "more");
			const updated = yield* plumbing.update(spec);
			assert.strictEqual(updated.action, "pinned", `${reasonOf(updated) ?? ""} ${detailOf(updated)}`);
		}),
	);

	it.effect("a relative url that resolves to a different repository is still a mismatch", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const { spec } = yield* relativeWorld();
			const out = yield* plumbing.mount({ ...spec, url: "file:///nowhere/other.git" });
			assert.strictEqual(reasonOf(out), "url-mismatch");
		}),
	);

	it.effect("one that climbs above the host is unresolvable: a mismatch, nothing is cloned", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const { spec, consumer } = yield* relativeWorld("../sub.git");
			gitOut(consumer, ["remote", "set-url", "origin", "https://h/super.git"]);
			gitOut(consumer, ["config", "-f", ".gitmodules", "submodule.vendor/docs.url", "../../../sub.git"]);
			const out = yield* plumbing.mount(spec);
			assert.strictEqual(reasonOf(out), "url-mismatch");
			assert.strictEqual(out.state._tag, "Missing");
		}),
	);

	it.effect("a superproject with no remote resolves against its own work tree", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const { spec, consumer, sub } = yield* relativeWorld();
			// consumer sits next to nothing named sub.git, so point the registered url at the real path relative to it.
			gitOut(consumer, ["remote", "remove", "origin"]);
			gitOut(consumer, ["config", "-f", ".gitmodules", "submodule.vendor/docs.url", "../rel/sub.git"]);
			const out = yield* plumbing.mount({ ...spec, url: sub.path });
			// Resolved against the work tree, the url names the declared repository: no mismatch. The submodule it
			// initialises names that local path as its origin, which the kit's untrusted mode refuses (network-only
			// remotes), so the next step in it is answered as a `local-config` skip naming the key.
			assert.notStrictEqual(reasonOf(out), "url-mismatch", detailOf(out));
			assert.strictEqual(reasonOf(out), "local-config", detailOf(out));
			assert.include(detailOf(out), "remote.origin.url");
		}),
	);

	it.effect("a trailing slash on the registered relative url is the same repository", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const { spec, consumer } = yield* relativeWorld();
			gitOut(consumer, ["config", "-f", ".gitmodules", "submodule.vendor/docs.url", "../sub.git/"]);
			const out = yield* plumbing.mount(spec);
			assert.strictEqual(out.action, "initialized", `${reasonOf(out) ?? ""} ${detailOf(out)}`);
		}),
	);
});
