// A submodule the consumer's clone registers but has not initialised, with a repository somebody made by hand at its
// path: `submodule update --init` would run `checkout <pin>` inside THAT repository with its own config (hooks,
// fsmonitor) and move its HEAD. The plumbing never runs it there: the state is a skip, in `mount` and in `update`.

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, layer } from "@effect/vitest";
import type { MountOutcome, MountState } from "@okfit/engine";
import { MountPlumbing } from "@okfit/engine";
import { Effect, Option } from "effect";
import { PlumbingLive, fingerprint, makeWorld, submoduleSpec, writeMarkerScript } from "../utils/mounts.js";
import { gitOut, gitRun } from "../utils/remotes.js";
import { strandedWorld } from "../utils/stranded.js";

const reasonOf = (outcome: MountOutcome): string | undefined => Option.getOrUndefined(outcome.reason);
const detailOf = (outcome: MountOutcome): string => Option.getOrElse(outcome.detail, () => "");
type RepoState = Extract<MountState, { _tag: "Repository" }>;
const repo = (state: MountState): RepoState => {
	if (state._tag !== "Repository") throw new Error(`expected a Repository, got ${state._tag}`);
	return state;
};

layer(PlumbingLive)("MountPlumbing: a registered, uninitialised submodule over a repository at its path", (it) => {
	for (const op of ["mount", "update"] as const) {
		it.effect(`${op}: hooks and fsmonitor never run, HEAD and branch and every byte stay, the skip says why`, () =>
			Effect.gen(function* () {
				const { plumbing, spec, snapshot, anyRan } = yield* strandedWorld({ armed: false });
				const before = snapshot();
				assert.strictEqual(before.branch, "mywork");
				const out = yield* plumbing[op](spec);
				assert.strictEqual(out.action, "skipped", detailOf(out));
				assert.strictEqual(reasonOf(out), "not-initialized");
				assert.include(detailOf(out), "git submodule init -- vendor/docs");
				assert.strictEqual(repo(out.state).branch._tag, "Some");
				assert.deepStrictEqual(snapshot(), before, "nothing changed in the checkout or the consumer's clone");
				assert.isFalse(anyRan());
				assert.notInclude(before.consumerConfig, "submodule.docs.url", "git submodule init was not run");
			}),
		);

		it.effect(
			`${op}: with hooks and fsmonitor armed it is skipped too (the config guard comes first), nothing runs`,
			() =>
				Effect.gen(function* () {
					const { plumbing, spec, snapshot, anyRan, clearMarks } = yield* strandedWorld({ armed: true });
					const before = snapshot();
					clearMarks();
					const out = yield* plumbing[op](spec);
					assert.isFalse(anyRan(), "neither marker exists");
					assert.strictEqual(out.action, "skipped", detailOf(out));
					assert.include(["local-config", "not-initialized"], reasonOf(out));
					assert.deepStrictEqual(snapshot(), before);
					// The control: raw git runs both and moves HEAD off the branch.
					const raw = gitRun(spec.superproject, ["submodule", "update", "--init", "--", "vendor/docs"]);
					assert.strictEqual(raw.status, 0, raw.stderr);
					assert.isTrue(anyRan(), "control: raw git ran the program");
					assert.strictEqual(
						gitOut(spec.path, ["rev-parse", "--abbrev-ref", "HEAD"]),
						"HEAD",
						"control: detached at the pin",
					);
				}),
		);
	}

	for (const op of ["mount", "update"] as const) {
		it.effect(`${op}: a non-empty plain directory at the path is a not-a-repository skip and is left as it is`, () =>
			Effect.gen(function* () {
				const { plumbing, spec } = yield* strandedWorld({ armed: false });
				rmSync(spec.path, { recursive: true, force: true });
				mkdirSync(spec.path, { recursive: true });
				writeFileSync(join(spec.path, "keep.txt"), "mine\n");
				const before = gitOut(spec.superproject, ["status", "--porcelain"]);
				const out = yield* plumbing[op](spec);
				assert.strictEqual(out.action, "skipped");
				assert.strictEqual(reasonOf(out), "not-a-repository");
				assert.strictEqual(gitOut(spec.superproject, ["status", "--porcelain"]), before);
				assert.isTrue(existsSync(join(spec.path, "keep.txt")));
				assert.isFalse(existsSync(join(spec.path, ".git")), "no repository was made in it");
			}),
		);
	}

	it.effect(
		"the list shows it truthfully and flags that mount skips it; inspect --fetch stays under the allow-list",
		() =>
			Effect.gen(function* () {
				const { plumbing, spec, snapshot, anyRan, clearMarks } = yield* strandedWorld({ armed: true });
				const before = snapshot();
				clearMarks();
				const inspected = repo(yield* plumbing.inspect(spec, { fetch: true }));
				assert.isFalse(anyRan(), "an armed checkout is read and never fetched into without the mode");
				assert.strictEqual(Option.getOrUndefined(inspected.branch), "mywork");
				assert.isTrue(inspected.notInitialized === true);
				assert.isAbove(inspected.localConfig.length, 0);
				assert.deepStrictEqual(snapshot(), before, "an armed checkout is not fetched into");
			}),
	);

	it.effect("a benign hand-made clone is fetched into under the untrusted mode only, and still skipped", () =>
		Effect.gen(function* () {
			const { plumbing, w, spec, snapshot } = yield* strandedWorld({ armed: false });
			yield* w.remote.push({ "a/new.md": "n\n" }, "more");
			const before = snapshot();
			const inspected = repo(yield* plumbing.inspect(spec, { fetch: true }));
			assert.isTrue(inspected.notInitialized === true);
			assert.strictEqual(inspected.behind, 1);
			const after = snapshot();
			assert.strictEqual(after.branch, "mywork");
			assert.strictEqual(after.consumerIndex, before.consumerIndex);
			assert.strictEqual(reasonOf(yield* plumbing.update(spec)), "not-initialized");
		}),
	);
});

layer(PlumbingLive)("MountPlumbing: a repository at the path of a submodule that is not registered at all", (it) => {
	const handMade = (armed: boolean) =>
		Effect.gen(function* () {
			const w = yield* makeWorld;
			const spec = submoduleSpec(w);
			mkdirSync(join(w.superRoot, "vendor"), { recursive: true });
			gitOut(w.superRoot, ["clone", "-q", w.remote.url, spec.path]);
			const marker = join(w.dir, "unregistered.marker");
			if (armed) {
				gitOut(spec.path, ["config", "core.fsmonitor", writeMarkerScript(join(w.dir, "unregistered.sh"), marker)]);
			}
			return { w, spec, marker };
		});

	it.effect("one that holds config okfit cannot vouch for is skipped: nothing is registered, nothing runs", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const { w, spec, marker } = yield* handMade(true);
			const before = fingerprint(w.superRoot);
			const out = yield* plumbing.mount(spec);
			assert.strictEqual(out.action, "skipped", detailOf(out));
			assert.strictEqual(reasonOf(out), "local-config");
			assert.isFalse(existsSync(marker), "the fsmonitor never ran");
			assert.strictEqual(gitOut(w.superRoot, ["ls-files", "-s"]), before.index, "the superproject index is unchanged");
			assert.isFalse(existsSync(join(w.superRoot, ".gitmodules")), "nothing was registered");
		}),
	);

	it.effect("one wired to another remote is skipped as url-mismatch and not registered", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const { w, spec } = yield* handMade(false);
			gitOut(spec.path, ["remote", "set-url", "origin", "file:///nowhere/else.git"]);
			const out = yield* plumbing.mount(spec);
			assert.strictEqual(reasonOf(out), "url-mismatch");
			assert.isFalse(existsSync(join(w.superRoot, ".gitmodules")), "nothing was registered");
		}),
	);
});
