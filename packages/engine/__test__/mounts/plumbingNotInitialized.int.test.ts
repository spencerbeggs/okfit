/**
 * @module-tag int
 */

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

	it.effect("a registered, uninitialised path whose origin is wrong is never told to `git submodule init`", () =>
		Effect.gen(function* () {
			const { plumbing, spec } = yield* strandedWorld({ armed: false });
			gitOut(spec.path, ["remote", "set-url", "origin", "https://nowhere.invalid/else.git"]);
			for (const run of [plumbing.mount(spec), plumbing.update(spec)]) {
				const out = yield* run;
				assert.strictEqual(out.action, "skipped");
				assert.notInclude(detailOf(out), "git submodule init");
				assert.notInclude(detailOf(out), "git submodule add");
			}
		}),
	);

	it.effect(
		"the list shows it truthfully and flags that mount skips it; inspect --fetch stays under the allow-list",
		() =>
			Effect.gen(function* () {
				const { plumbing, spec, snapshot, anyRan, clearMarks } = yield* strandedWorld({ armed: true });
				const before = snapshot();
				clearMarks();
				const inspected = repo(yield* plumbing.inspect(spec, { fetch: true }));
				assert.isFalse(anyRan(), "an armed checkout is read and never fetched into without the mode");
				// The kit's allow-list refuses the armed repository before any spawn in it: what the superproject says of the
				// path (not initialised) and the refused keys are all the list shows; nothing inside it is read.
				assert.isTrue(Option.isNone(inspected.branch), "nothing inside the refused checkout is read");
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
	/** A repository at the path, origin equal to the declared URL; `wip` adds a branch, an unpublished commit and a dirty file. */
	const handMade = (kind: "clean" | "wip" | "armed" | "elsewhere") =>
		Effect.gen(function* () {
			const w = yield* makeWorld;
			const spec = submoduleSpec(w);
			mkdirSync(join(w.superRoot, "vendor"), { recursive: true });
			gitOut(w.superRoot, ["clone", "-q", spec.url, spec.path]);
			const marker = join(w.dir, "unregistered.marker");
			if (kind === "wip") {
				gitOut(spec.path, ["checkout", "-q", "-b", "wip"]);
				writeFileSync(join(spec.path, "mine.md"), "mine\n");
				gitOut(spec.path, ["add", "mine.md"]);
				gitOut(spec.path, ["commit", "-q", "-m", "unpublished"]);
				writeFileSync(join(spec.path, "dirty.md"), "dirty\n");
			}
			if (kind === "armed") {
				gitOut(spec.path, ["config", "core.fsmonitor", writeMarkerScript(join(w.dir, "unregistered.sh"), marker)]);
			}
			if (kind === "elsewhere") gitOut(spec.path, ["remote", "set-url", "origin", "https://nowhere.invalid/else.git"]);
			return { w, spec, marker };
		});

	for (const kind of ["clean", "wip", "armed", "elsewhere"] as const) {
		for (const op of ["mount", "update"] as const) {
			it.effect(
				`${kind}: ${op} never adopts it: not-initialized, nothing staged, nothing registered, nothing changed`,
				() =>
					Effect.gen(function* () {
						const plumbing = yield* MountPlumbing;
						const { w, spec, marker } = yield* handMade(kind);
						const before = { index: gitOut(w.superRoot, ["ls-files", "-s"]), checkout: fingerprint(spec.path) };
						rmSync(marker, { force: true });
						const out = yield* plumbing[op](spec);
						assert.isFalse(existsSync(marker), "no program ran");
						assert.strictEqual(out.action, "skipped", detailOf(out));
						assert.strictEqual(reasonOf(out), "not-initialized");
						if (kind === "elsewhere") {
							// a wrong origin is never invited to be added: its origin is named instead
							assert.include(detailOf(out), "its origin is https://nowhere.invalid/else.git, not the declared remote");
							assert.include(detailOf(out), "it is not the repository this checkout declares");
							assert.notInclude(detailOf(out), "git submodule add");
						} else {
							assert.strictEqual(
								detailOf(out),
								`run \`git submodule add ${spec.url} vendor/docs\` yourself if it is the one you want`,
							);
						}
						assert.strictEqual(gitOut(w.superRoot, ["ls-files", "-s"]), before.index, "nothing staged");
						assert.isFalse(existsSync(join(w.superRoot, ".gitmodules")), "nothing registered");
						assert.deepStrictEqual(fingerprint(spec.path), before.checkout);
					}),
			);
		}
	}

	it.effect("the list flags it, so the report can say mount will skip it", () =>
		Effect.gen(function* () {
			const plumbing = yield* MountPlumbing;
			const { spec } = yield* handMade("wip");
			const state = repo(yield* plumbing.inspect(spec, { fetch: false }));
			assert.isTrue(state.notInitialized === true);
		}),
	);
});
