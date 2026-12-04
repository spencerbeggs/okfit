/**
 * @module-tag int
 */

// The user's GLOBAL `url.<base>.insteadOf` (the recommended ssh or token route) rewrites every URL git fetches. The
// checkout's `origin` is compared as WRITTEN in its config, so a rewrite never reads as a different remote; a rewrite
// stored in the checkout's own config is still refused by the allow-list.

import { writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { assert, layer } from "@effect/vitest";
import { Git } from "@effected/git";
import type { MountOutcome, MountSpec, MountState } from "@okfit/engine";
import { MountPlumbing } from "@okfit/engine";
import { Effect, Option } from "effect";
import type { World } from "../utils/mounts.js";
import { PlumbingLive, cloneSpec, makeWorld, submoduleSpec } from "../utils/mounts.js";
import { gitOut } from "../utils/remotes.js";

type RepoState = Extract<MountState, { _tag: "Repository" }>;
const repo = (state: MountState): RepoState => {
	if (state._tag !== "Repository") throw new Error(`expected a Repository, got ${state._tag}`);
	return state;
};
const reasonOf = (outcome: MountOutcome): string | undefined => Option.getOrUndefined(outcome.reason);
const detailOf = (outcome: MountOutcome): string => Option.getOrElse(outcome.detail, () => "");

/** A world whose declared URL does not exist: only the user's global config maps it onto the real remote. */
const rewritten = (w: World) => {
	const declared = `https://nowhere.invalid/${basename(w.remote.path)}`;
	const config = join(w.dir, "user.gitconfig");
	writeFileSync(config, `[url "file://${dirname(w.remote.path)}/"]\n\tinsteadOf = https://nowhere.invalid/\n`);
	return { declared, asUser: Git.withRunOptions({ env: { GIT_CONFIG_GLOBAL: config } }) };
};

layer(PlumbingLive)("MountPlumbing: a global insteadOf rewrite of the declared URL", (it) => {
	const SHAPES: ReadonlyArray<readonly [string, (w: World, url: string) => MountSpec, string]> = [
		["clone", (w, url) => cloneSpec(w, { url }), "fast-forwarded"],
		["submodule", (w, url) => submoduleSpec(w, { url }), "pinned"],
	];
	for (const [label, make, moved] of SHAPES) {
		it.effect(`${label}: mount, list, fetch and update all work, and nothing reads as a mismatch`, () =>
			Effect.gen(function* () {
				const plumbing = yield* MountPlumbing;
				const w = yield* makeWorld;
				const { declared, asUser } = rewritten(w);
				const spec = make(w, declared);
				const mounted = yield* plumbing.mount(spec).pipe(asUser);
				assert.include(["cloned", "added"], mounted.action, detailOf(mounted));
				assert.isTrue(Option.isNone(repo(mounted.state).urlMismatch));
				const listed = repo(yield* plumbing.inspect(spec, { fetch: false }).pipe(asUser));
				assert.isTrue(Option.isNone(listed.urlMismatch), "the list reads no `wired to`");
				assert.deepStrictEqual(listed.localConfig, []);
				assert.strictEqual(
					gitOut(spec.path, ["config", "--local", "remote.origin.url"]),
					declared,
					"git stored the URL as written",
				);
				yield* w.remote.push({ "a/new.md": "n\n" }, "more");
				const fetched = repo(yield* plumbing.inspect(spec, { fetch: true }).pipe(asUser));
				assert.strictEqual(fetched.behind, 1, "the fetch went through the user's rewrite");
				assert.strictEqual(fetched.fetchProblem, undefined);
				const updated = yield* plumbing.update(spec).pipe(asUser);
				assert.strictEqual(updated.action, moved, `${reasonOf(updated) ?? ""} ${detailOf(updated)}`);
			}),
		);
	}

	it.effect("a submodule initialised from a fresh clone of the consumer is not a mismatch either", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const { declared, asUser } = rewritten(w);
			yield* plumbing.mount(submoduleSpec(w, { url: declared })).pipe(asUser);
			gitOut(w.superRoot, ["commit", "-q", "-m", "add docs"]);
			const fresh = join(w.dir, "fresh");
			gitOut(w.dir, ["clone", "-q", w.superRoot, fresh]);
			const spec = submoduleSpec(w, { url: declared, superproject: fresh, path: join(fresh, "vendor", "docs") });
			const out = yield* plumbing.mount(spec).pipe(asUser);
			assert.strictEqual(out.action, "initialized", `${reasonOf(out) ?? ""} ${detailOf(out)}`);
			assert.isTrue(Option.isNone(repo(out.state).urlMismatch));
			assert.strictEqual(reasonOf(yield* plumbing.update(spec).pipe(asUser)), undefined);
		}),
	);

	it.effect("a rewrite stored in the checkout's OWN config is still refused", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w);
			yield* plumbing.mount(spec);
			gitOut(spec.path, ["config", "--local", "url.https://elsewhere.invalid/.insteadOf", w.remote.url]);
			const out = yield* plumbing.update(spec);
			assert.strictEqual(reasonOf(out), "local-config");
		}),
	);
});
