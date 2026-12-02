// What the mount plumbing owes the kit's untrusted mode and its follow-state: the allow-list of a checkout's own git
// config, the mode on every spawn inside a checkout (and its absence in the superproject), no recursion into a mounted
// repository's own submodules, a rewritten submodule URL, and "not fetched yet". Every closed vector has a raw-git
// control proving the marker appears without the protection.

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { assert, layer, it as plainIt } from "@effect/vitest";
import { Git, OperationInProgressError } from "@effected/git";
import type { GitSpawn } from "@effected/git/testing";
import { GitFixture } from "@effected/git/testing";
import type { MountOutcome, MountSpec, MountState } from "@okfit/engine";
import { MountPlumbing } from "@okfit/engine";
import { Effect, FileSystem, Layer, Option } from "effect";
import type { World } from "../utils/mounts.js";
import {
	AnyProtocolPlumbingLive,
	PlumbingLive,
	cloneSpec,
	makeWorld,
	submoduleSpec,
	writeMarkerScript,
} from "../utils/mounts.js";
import { withNested } from "../utils/nested.js";
import { GitFixtureRewrite, REWRITE_CONFIG, networkUrl } from "../utils/network.js";
import { gitOut, gitRun, makeRemote } from "../utils/remotes.js";

type RepoState = Extract<MountState, { _tag: "Repository" }>;
const repo = (state: MountState): RepoState => {
	if (state._tag !== "Repository") throw new Error(`expected a Repository, got ${state._tag}`);
	return state;
};
const reasonOf = (outcome: MountOutcome): string | undefined => Option.getOrUndefined(outcome.reason);
const detailOf = (outcome: MountOutcome): string => Option.getOrElse(outcome.detail, () => "");
const some = <A>(a: A) => Option.some(a);
const ran = (marker: string) => existsSync(marker);

/** The value a spawn ran with for `key` (git lower-cases the key): the last entry, which is the one in force. */
const effective = (spawn: GitSpawn, key: string): string | undefined =>
	spawn.config.filter((entry) => entry.key.toLowerCase() === key).at(-1)?.value;

const SHAPES: ReadonlyArray<readonly [string, (w: World) => MountSpec]> = [
	["clone", (w) => cloneSpec(w)],
	["sparse clone", (w) => cloneSpec(w, { sparse: some(["a"]) })],
	["clone following a branch", (w) => cloneSpec(w, { branch: some("main") })],
	["submodule", (w) => submoduleSpec(w)],
	["sparse submodule", (w) => submoduleSpec(w, { sparse: some(["a", "b"]) })],
];

layer(PlumbingLive)("MountPlumbing: a checkout okfit made holds only keys git writes for one", (it) => {
	for (const [label, make] of SHAPES) {
		it.effect(
			`${label}: mounted, fast-forwarded and re-selected, localConfig stays empty and it is never skipped`,
			() =>
				Effect.gen(function* () {
					const plumbing = yield* MountPlumbing;
					const w = yield* makeWorld;
					const spec = make(w);
					const mounted = yield* plumbing.mount(spec);
					assert.notStrictEqual(mounted.action, "skipped", detailOf(mounted));
					assert.deepStrictEqual(repo(mounted.state).localConfig, []);
					assert.deepStrictEqual(repo(yield* plumbing.inspect(spec, { fetch: false })).localConfig, []);
					yield* w.remote.push({ "a/new.md": "n\n" }, "more");
					const updated = yield* plumbing.update(spec);
					assert.notStrictEqual(reasonOf(updated), "local-config");
					assert.deepStrictEqual(repo(updated.state).localConfig, []);
					// A changed list rewrites the sparse config; so does switching it off.
					const reselected = yield* plumbing.mount({ ...spec, sparse: some(["c"]) });
					assert.deepStrictEqual(repo(reselected.state).localConfig, []);
					const disabled = yield* plumbing.mount({ ...spec, sparse: Option.none() });
					assert.notStrictEqual(reasonOf(disabled), "local-config");
					assert.deepStrictEqual(repo(disabled.state).localConfig, []);
				}),
		);
	}

	it.effect("a submodule initialised from a fresh clone of the superproject holds only those keys too", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			yield* plumbing.mount(submoduleSpec(w));
			gitOut(w.superRoot, ["commit", "-q", "-m", "add docs"]);
			const fresh = join(w.dir, "fresh");
			gitOut(w.dir, ["clone", "-q", w.superRoot, fresh]);
			const spec = submoduleSpec(w, {
				superproject: fresh,
				path: join(fresh, "vendor", "docs"),
				sparse: some(["a"]),
			});
			const out = yield* plumbing.mount(spec);
			assert.strictEqual(out.action, "initialized");
			assert.deepStrictEqual(repo(out.state).localConfig, []);
		}),
	);
});

/** Settings a person may put on a checkout by hand, and what git writes: each must leave it unskipped. */
const ALLOWED: ReadonlyArray<readonly [string, string]> = [
	["core.repositoryformatversion", "0"],
	["core.filemode", "true"],
	["core.bare", "false"],
	["core.logallrefupdates", "true"],
	["core.ignorecase", "false"],
	["core.precomposeunicode", "false"],
	["core.symlinks", "true"],
	["core.sparsecheckout", "false"],
	["core.sparsecheckoutcone", "false"],
	["core.autocrlf", "false"],
	["core.eol", "lf"],
	["core.safecrlf", "false"],
	["extensions.worktreeConfig", "true"],
	["index.sparse", "false"],
	["index.version", "2"],
	["remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
	["branch.main.remote", "origin"],
	["branch.main.merge", "refs/heads/main"],
	["branch.main.rebase", "false"],
	["submodule.docs.active", "true"],
	["submodule.docs.update", "checkout"],
	["submodule.docs.branch", "main"],
	["user.name", "A Person"],
	["user.email", "a@example.invalid"],
	["pull.rebase", "false"],
	["pull.rebase", "true"],
	["pull.rebase", "merges"],
	["pull.ff", "only"],
	["init.defaultBranch", "main"],
];

/** The keys of {@link ALLOWED} the kit's own allow-list refuses (round 3): okfit's list admits them, the pair does not. */
const KIT_REFUSED: ReadonlySet<string> = new Set([
	"core.eol",
	"core.safecrlf",
	"index.sparse",
	"index.version",
	"pull.ff",
	"init.defaultBranch",
]);

layer(PlumbingLive)("MountPlumbing: the keys a person may set on a checkout do not skip it", (it) => {
	for (const [key, value] of ALLOWED.filter(([key]) => !KIT_REFUSED.has(key))) {
		it.effect(`${key} is allowed: update still fast-forwards`, () =>
			Effect.gen(function* () {
				const plumbing = yield* MountPlumbing;
				const w = yield* makeWorld;
				const spec = cloneSpec(w);
				yield* plumbing.mount(spec);
				gitOut(spec.path, ["config", "--local", key, value]);
				yield* w.remote.push({ "a/new.md": "n\n" }, "more");
				assert.deepStrictEqual(repo(yield* plumbing.inspect(spec, { fetch: false })).localConfig, [], key);
				assert.strictEqual((yield* plumbing.update(spec)).action, "fast-forwarded");
			}),
		);
	}

	// okfit's own list admits these, the kit's allow-list (the first layer of its untrusted mode) does not: the checkout is
	// skipped `local-config` with the key named, the kit's refusal read as the answer. The pair of lists is the stricter one.
	for (const [key, value] of ALLOWED.filter(([key]) => KIT_REFUSED.has(key))) {
		it.effect(`${key} is on okfit's list but the kit refuses it: skipped local-config, key named`, () =>
			Effect.gen(function* () {
				const plumbing = yield* MountPlumbing;
				const w = yield* makeWorld;
				const spec = cloneSpec(w);
				yield* plumbing.mount(spec);
				gitOut(spec.path, ["config", "--local", key, value]);
				yield* w.remote.push({ "a/new.md": "n\n" }, "more");
				assert.deepStrictEqual(repo(yield* plumbing.inspect(spec, { fetch: false })).localConfig, [key.toLowerCase()]);
				const out = yield* plumbing.update(spec);
				assert.strictEqual(reasonOf(out), "local-config");
				assert.include(detailOf(out), key.toLowerCase());
			}),
		);
	}

	// Five allowed keys can carry a value that names a program, a refused transport or an editor: the KEY is then not allowed.
	const REFUSED_VALUES: ReadonlyArray<readonly [string, string]> = [
		["submodule.docs.update", "!SECRETVALUE-program"],
		["submodule.docs.update", "  !SECRETVALUE-program"],
		["submodule.docs.url", "ext::sh -c SECRETVALUE"],
		["submodule.docs.url", "EXT::sh -c SECRETVALUE"],
		["submodule.docs.url", "fd::17/SECRETVALUE"],
		["remote.origin.url", "ext::sh -c SECRETVALUE"],
		["remote.origin.url", "FD::3/SECRETVALUE"],
		["pull.rebase", "interactive"],
		["pull.rebase", "I"],
		["pull.rebase", " i "],
		["branch.main.rebase", "interactive"],
		["branch.main.rebase", "i"],
	];
	for (const [key, value] of REFUSED_VALUES) {
		it.effect(
			`${key} = ${JSON.stringify(value.slice(0, 12))} is refused by its value: skipped, key named, value never printed`,
			() =>
				Effect.gen(function* () {
					const plumbing = yield* MountPlumbing;
					const w = yield* makeWorld;
					const spec = cloneSpec(w);
					yield* plumbing.mount(spec);
					gitOut(spec.path, ["config", "--local", key, value]);
					yield* w.remote.push({ "a/new.md": "n\n" }, "more");
					const tracked = gitOut(spec.path, ["rev-parse", "refs/remotes/origin/main"]);
					const state = repo(yield* plumbing.inspect(spec, { fetch: true }));
					assert.deepStrictEqual(state.localConfig, [key.toLowerCase()]);
					assert.strictEqual(
						gitOut(spec.path, ["rev-parse", "refs/remotes/origin/main"]),
						tracked,
						"inspect did not fetch",
					);
					for (const run of [plumbing.update(spec), plumbing.mount(spec)]) {
						const out = yield* run;
						assert.strictEqual(reasonOf(out), "local-config");
						assert.include(detailOf(out), key.toLowerCase());
						assert.notInclude(detailOf(out), "SECRETVALUE");
					}
				}),
		);
	}

	it.effect(
		"ordinary values of those keys stay allowed: update = merge and an https url; a file:// url is the kit's to refuse",
		() =>
			Effect.gen(function* () {
				const plumbing = yield* MountPlumbing;
				const w = yield* makeWorld;
				const spec = cloneSpec(w);
				yield* plumbing.mount(spec);
				gitOut(spec.path, ["config", "--local", "submodule.docs.update", "merge"]);
				gitOut(spec.path, ["config", "--local", "submodule.docs.url", "https://example.invalid/o/r.git"]);
				assert.deepStrictEqual(repo(yield* plumbing.inspect(spec, { fetch: false })).localConfig, []);
				// The kit's network-only rule: a local submodule address in the checkout's own config is refused, named.
				gitOut(spec.path, ["config", "--local", "submodule.other.url", `file://${w.remote.path}`]);
				assert.deepStrictEqual(repo(yield* plumbing.inspect(spec, { fetch: false })).localConfig, [
					"submodule.other.url",
				]);
			}),
	);

	it.effect("submodule.<n>.url and remote.origin.url are allowed, a second remote is not", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w);
			yield* plumbing.mount(spec);
			gitOut(spec.path, ["config", "--local", "submodule.docs.url", spec.url]);
			assert.deepStrictEqual(repo(yield* plumbing.inspect(spec, { fetch: false })).localConfig, []);
			gitOut(spec.path, ["remote", "add", "fork", spec.url]);
			assert.deepStrictEqual(repo(yield* plumbing.inspect(spec, { fetch: false })).localConfig, [
				"remote.fork.fetch",
				"remote.fork.url",
			]);
		}),
	);

	it.effect("detail names at most five keys and counts them, and never prints a value", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w);
			yield* plumbing.mount(spec);
			for (const key of ["a.k1", "a.k2", "a.k3", "a.k4", "a.k5", "a.k6", "a.k7"])
				gitOut(spec.path, ["config", "--local", key, "SECRETVALUE"]);
			const out = yield* plumbing.update(spec);
			assert.strictEqual(reasonOf(out), "local-config");
			assert.include(detailOf(out), "7 key(s)");
			assert.include(detailOf(out), "a.k5");
			assert.notInclude(detailOf(out), "a.k6");
			assert.include(detailOf(out), "and 2 more");
			assert.notInclude(detailOf(out), "SECRETVALUE");
		}),
	);

	it.effect(
		"core.alternateRefsCommand with an alternates file: raw git runs it on a fetch, the plumbing skips and does not",
		() =>
			Effect.gen(function* () {
				const plumbing = yield* MountPlumbing;
				const w = yield* makeWorld;
				const spec = cloneSpec(w);
				yield* plumbing.mount(spec);
				const alternate = join(w.dir, "alternate.git");
				gitOut(w.dir, ["clone", "-q", "--bare", w.remote.url, alternate]);
				writeFileSync(join(spec.path, ".git", "objects", "info", "alternates"), `${join(alternate, "objects")}\n`);
				const marker = join(w.dir, "alternate.marker");
				gitOut(spec.path, [
					"config",
					"core.alternateRefsCommand",
					writeMarkerScript(join(w.dir, "alt.sh"), marker, "exit 0"),
				]);
				yield* w.remote.push({ "a/new.md": "n\n" }, "more");
				const inspected = repo(yield* plumbing.inspect(spec, { fetch: true }));
				assert.deepStrictEqual(inspected.localConfig, ["core.alternaterefscommand"]);
				for (const run of [plumbing.update(spec), plumbing.mount(spec)]) {
					assert.strictEqual(reasonOf(yield* run), "local-config");
				}
				assert.isFalse(ran(marker), "the plumbing never ran it");
				gitOut(spec.path, ["fetch", "-q", "origin"]);
				assert.isTrue(ran(marker), "control: a raw fetch runs it");
			}),
	);
});

layer(PlumbingLive)("MountPlumbing: no recursion into a mounted repository's own submodules", (it) => {
	for (const kind of ["clone", "submodule"] as const) {
		it.effect(`${kind}: update does not run the nested submodule's program or move it; raw git does`, () =>
			Effect.gen(function* () {
				const { plumbing, w, spec, marker, advance, nestedHead } = yield* withNested(kind);
				const before = nestedHead();
				assert.deepStrictEqual(repo(yield* plumbing.inspect(spec, { fetch: false })).localConfig, []);
				yield* advance;
				// The user's own settings ask for recursion; the plumbing pins it off for what it runs.
				const userConfig = join(w.dir, "user.gitconfig");
				writeFileSync(
					userConfig,
					`[include]\n\tpath = ${REWRITE_CONFIG}\n[fetch]\n\trecurseSubmodules = true\n[submodule]\n\trecurse = true\n`,
				);
				const asUser = Git.withRunOptions({ env: { GIT_CONFIG_GLOBAL: userConfig } });
				const out = yield* plumbing.update(spec).pipe(asUser);
				assert.strictEqual(out.action, kind === "clone" ? "fast-forwarded" : "pinned", detailOf(out));
				assert.isFalse(ran(marker), "the nested program never ran");
				assert.strictEqual(nestedHead(), before, "the nested checkout was not moved");
				yield* advance;
				const fetched = gitRun(spec.path, ["fetch", "origin"], { env: { GIT_CONFIG_GLOBAL: userConfig } });
				assert.strictEqual(fetched.status, 0, fetched.stderr);
				assert.isTrue(ran(marker), "control: a raw fetch recurses into it");
			}),
		);
	}
});

layer(PlumbingLive)("MountPlumbing: a rewritten submodule URL in the superproject's config", (it) => {
	it.effect("is a url-mismatch at mount, and the fork is never cloned; raw git would clone it", () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			yield* plumbing.mount(submoduleSpec(w));
			gitOut(w.superRoot, ["commit", "-q", "-m", "add docs"]);
			const fresh = join(w.dir, "fresh");
			gitOut(w.dir, ["clone", "-q", w.superRoot, fresh]);
			const fork = yield* makeRemote(w.dir, { "fork.md": "fork\n", "root.md": "root\n" }, { name: "fork" });
			gitOut(fresh, ["config", "submodule.docs.url", fork.url]);
			const spec = submoduleSpec(w, { superproject: fresh, path: join(fresh, "vendor", "docs") });
			const out = yield* plumbing.mount(spec);
			assert.strictEqual(out.action, "skipped");
			assert.strictEqual(reasonOf(out), "url-mismatch");
			assert.strictEqual(out.state._tag, "Missing");
			assert.isFalse(yield* fs.exists(join(spec.path, "fork.md")));
			// The fork lacks the recorded commit, so the raw update fails after it has cloned the fork.
			gitRun(fresh, ["submodule", "update", "--init", "-q", "vendor/docs"]);
			assert.strictEqual(
				gitOut(fresh, ["config", "--file", join(fresh, ".git", "modules", "docs", "config"), "remote.origin.url"]),
				fork.url,
				"control: raw git clones the rewritten URL",
			);
		}),
	);

	it.effect("the same URL spelled in the config is not a mismatch", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			yield* plumbing.mount(submoduleSpec(w));
			gitOut(w.superRoot, ["commit", "-q", "-m", "add docs"]);
			const fresh = join(w.dir, "fresh");
			gitOut(w.dir, ["clone", "-q", w.superRoot, fresh]);
			gitOut(fresh, ["config", "submodule.docs.url", networkUrl(w.remote.url)]);
			const out = yield* plumbing.mount(submoduleSpec(w, { superproject: fresh, path: join(fresh, "vendor", "docs") }));
			assert.strictEqual(out.action, "initialized");
		}),
	);
});

layer(PlumbingLive)("MountPlumbing: a branch that was never fetched is not up to date", (it) => {
	it.effect("inspect({ fetch: false }) says fetched: false, and a fetch makes it true", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w);
			const mounted = repo((yield* plumbing.mount(spec)).state);
			assert.isTrue(mounted.fetched);
			gitOut(spec.path, ["update-ref", "-d", "refs/remotes/origin/main"]);
			yield* w.remote.push({ "a/new.md": "n\n" }, "more");
			const unfetched = repo(yield* plumbing.inspect(spec, { fetch: false }));
			assert.isFalse(unfetched.fetched);
			assert.strictEqual(unfetched.following, "main");
			assert.strictEqual(unfetched.ahead + unfetched.behind, 0, "nothing was compared");
			const fetched = repo(yield* plumbing.inspect(spec, { fetch: true }));
			assert.isTrue(fetched.fetched);
			assert.strictEqual(fetched.behind, 1);
		}),
	);

	it.effect("update fetches it and carries on", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w);
			yield* plumbing.mount(spec);
			gitOut(spec.path, ["update-ref", "-d", "refs/remotes/origin/main"]);
			yield* w.remote.push({ "a/new.md": "n\n" }, "more");
			assert.strictEqual((yield* plumbing.update(spec)).action, "fast-forwarded");
		}),
	);

	it.effect("a spec branch named but not fetched reports its own name", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			yield* w.remote.push({ "x.md": "x\n" }, "on dev", { branch: "dev" });
			const spec = cloneSpec(w, { branch: some("dev") });
			yield* plumbing.mount(spec);
			gitOut(spec.path, ["update-ref", "-d", "refs/remotes/origin/dev"]);
			const state = repo(yield* plumbing.inspect(spec, { fetch: false }));
			assert.isFalse(state.fetched);
			assert.strictEqual(state.following, "dev");
		}),
	);
});

layer(PlumbingLive)("MountPlumbing: an operation in progress, read by the kit", (it) => {
	it.effect("a `git am` in progress reads as a rebase", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w);
			yield* plumbing.mount(spec);
			// A patch from another history that cannot apply: `git am` stops and leaves its state in the git directory.
			const other = join(w.dir, "other");
			gitOut(w.dir, ["clone", "-q", w.remote.url, other]);
			writeFileSync(join(other, "root.md"), "from other\n");
			gitOut(other, ["commit", "-q", "-am", "other"]);
			const patch = join(w.dir, "other.patch");
			writeFileSync(patch, `${gitOut(other, ["format-patch", "-1", "--stdout"])}\n`);
			writeFileSync(join(spec.path, "root.md"), "local\n");
			gitOut(spec.path, ["commit", "-q", "-am", "local"]);
			gitRun(spec.path, ["am", patch]);
			assert.isTrue(existsSync(join(spec.path, ".git", "rebase-apply")), "the am is stopped");
			const state = repo(yield* plumbing.inspect(spec, { fetch: false }));
			assert.deepStrictEqual(state.operation, some("rebase"));
			const out = yield* plumbing.update(spec);
			assert.strictEqual(reasonOf(out), "in-progress");
			assert.strictEqual(detailOf(out), "rebase");
		}),
	);
});

// Outside `layer(...)`: a nested provide would reuse the outer, already-built plumbing instead of the faulty one.
plainIt.describe("MountPlumbing: an operation that begins mid-update", () => {
	plainIt.effect("between the state read and the merge it is skipped as in-progress", () =>
		Effect.gen(function* () {
			// The kit's fault layer: only `mergeFastForward` is replaced, every other member is the real one.
			const faults = GitFixture.faults({
				mergeFastForward: (_original, cwd) => Effect.fail(new OperationInProgressError({ cwd, operation: "rebase" })),
			});
			const Racy = faults.layer.pipe(Layer.provide(Git.layer));
			yield* Effect.gen(function* () {
				const w = yield* makeWorld;
				const plumbing = yield* MountPlumbing;
				const spec = cloneSpec(w);
				yield* plumbing.mount(spec);
				yield* w.remote.push({ "a/new.md": "n\n" }, "more");
				const out = yield* plumbing.update(spec);
				assert.strictEqual(out.action, "skipped");
				assert.strictEqual(reasonOf(out), "in-progress");
				assert.strictEqual(detailOf(out), "rebase");
			}).pipe(
				Effect.provide(
					MountPlumbing.layer.pipe(
						Layer.provide(Racy),
						Layer.provideMerge(Layer.mergeAll(GitFixtureRewrite, NodeServices.layer)),
					),
				),
			);
		}),
	);
});

layer(PlumbingLive)("MountPlumbing: the untrusted mode is on every spawn inside a checkout", (it) => {
	const WATCHED = ["core.fsmonitor", "core.hookspath"];

	it.effect("update of a clone: every spawn carries fsmonitor off and hooks off, and a fetch never recurses", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = cloneSpec(w, { sparse: some(["a"]) });
			yield* plumbing.mount(spec);
			yield* w.remote.push({ "a/new.md": "n\n" }, "more");
			const [out, spawns] = yield* GitFixture.recordSpawns(plumbing.update(spec), { config: WATCHED });
			assert.strictEqual(out.action, "fast-forwarded");
			const own = spawns.filter((spawn) => !spawn.child);
			assert.isAbove(own.length, 5);
			const subcommands = own.map((spawn) =>
				spawn.argv.find((arg, i) => i > 0 && !arg.startsWith("-") && spawn.argv[i - 1] !== "-c"),
			);
			for (const needed of ["fetch", "merge"]) assert.include(subcommands, needed);
			// Everything an update of a clone runs, runs inside that clone: no spawn ran under the superproject or anywhere else.
			assert.deepStrictEqual(
				[...new Set(own.map((spawn) => spawn.cwd))],
				[spec.path],
				"every spawn of an update ran in the checkout",
			);
			for (const spawn of own) {
				const label = spawn.argv.join(" ");
				assert.strictEqual(effective(spawn, "core.fsmonitor"), "false", label);
				assert.strictEqual(effective(spawn, "core.hookspath"), "/dev/null", label);
				// A fetch never recurses into the mounted repository's own submodules.
				if (spawn.argv.includes("fetch")) assert.include(spawn.argv, "--no-recurse-submodules", label);
			}
		}),
	);

	it.effect("clone of a missing checkout is not under the mode and carries the kit's transport pins", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const [, spawns] = yield* GitFixture.recordSpawns(plumbing.mount(cloneSpec(w)), {
				config: [...WATCHED, "protocol.ext.allow", "protocol.fd.allow"],
			});
			const clone = spawns.find((spawn) => !spawn.child && spawn.argv.includes("clone"));
			if (clone === undefined) return assert.fail("no clone spawn was recorded");
			assert.strictEqual(effective(clone, "protocol.ext.allow"), "never");
			assert.strictEqual(effective(clone, "protocol.fd.allow"), "never");
			assert.notStrictEqual(
				effective(clone, "core.hookspath"),
				"/dev/null",
				"the superproject's clone is not under the mode",
			);
		}),
	);

	it.effect("the superproject's own operations (stage the gitlink, read the submodule) are not under the mode", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const w = yield* makeWorld;
			const spec = submoduleSpec(w);
			yield* plumbing.mount(spec);
			yield* w.remote.push({ "a/new.md": "n\n" }, "more");
			const [out, spawns] = yield* GitFixture.recordSpawns(plumbing.update(spec), { config: WATCHED });
			assert.strictEqual(out.action, "pinned");
			const own = spawns.filter((spawn) => !spawn.child);
			const stage = own.find((spawn) => spawn.argv.includes("add"));
			if (stage === undefined) return assert.fail("no `git add` was recorded");
			// The consumer's own write, not under the untrusted mode: only the hooks and fsmonitor that the nested repository's
			// index refresh would run are switched off for it (no `protocol.ext.allow` or filter neutralising).
			assert.strictEqual(effective(stage, "core.hookspath"), "/dev/null");
			assert.strictEqual(effective(stage, "core.fsmonitor"), "false");
			assert.isUndefined(effective(stage, "protocol.ext.allow"), "not the untrusted mode");
			const status = own.find((spawn) => spawn.argv.includes("submodule") && spawn.argv.includes("status"));
			if (status === undefined) return assert.fail("no `git submodule status` was recorded");
			assert.notStrictEqual(effective(status, "core.hookspath"), "/dev/null");
			// What runs inside the checkout is under it.
			const fetch = own.find((spawn) => spawn.argv.includes("fetch"));
			assert.strictEqual(fetch === undefined ? undefined : effective(fetch, "core.hookspath"), "/dev/null");
		}),
	);
});

layer(AnyProtocolPlumbingLive)(
	"MountPlumbing: the kit closes ext:: and fd:: for its network members by default",
	(it) => {
		it.effect("a user config that enables ext:: does not make clone, fetch or submoduleAdd run the command", () =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const git = yield* Git;
				const w = yield* makeWorld;
				const userConfig = join(w.dir, "ext.gitconfig");
				writeFileSync(
					userConfig,
					`[include]\n\tpath = ${REWRITE_CONFIG}\n[protocol "ext"]\n\tallow = always\n[protocol "fd"]\n\tallow = always\n`,
				);
				const asUser = Git.withRunOptions({ env: { GIT_CONFIG_GLOBAL: userConfig } });
				const url = (name: string) => `ext::sh -c "touch% ${join(w.dir, name)}"`;
				// The control: with the user's config in force and the pins overridden, the command runs.
				yield* Effect.ignore(
					git.clone(w.dir, { url: `ext::sh -c touch% ${join(w.dir, "control")}`, directory: join(w.dir, "ctl") }).pipe(
						Git.withRunOptions({
							env: { GIT_CONFIG_GLOBAL: userConfig },
							config: { "protocol.ext.allow": "always" },
						}),
					),
				);
				assert.isTrue(yield* fs.exists(join(w.dir, "control")), "control: ext:: runs when it is enabled");
				yield* Effect.ignore(
					git
						.clone(w.dir, { url: `ext::sh -c touch% ${join(w.dir, "cloned")}`, directory: join(w.dir, "x") })
						.pipe(asUser),
				);
				yield* Effect.ignore(git.fetch(w.superRoot, { remote: url("fetched"), ref: "main" }).pipe(asUser));
				yield* Effect.ignore(
					git
						.submoduleAdd(w.superRoot, { url: `ext::sh -c touch% ${join(w.dir, "added")}`, path: "vendor/x" })
						.pipe(asUser),
				);
				for (const name of ["cloned", "fetched", "added"]) assert.isFalse(yield* fs.exists(join(w.dir, name)), name);
			}),
		);
	},
);
