/**
 * @module-tag int
 */

// okfit runs no command in the consumer's repository that descends into a nested repository: `git status` there runs
// each gitlink's own programs (fsmonitor, post-index-change), including a checkout this very run skipped.

import { assert, layer } from "@effect/vitest";
import { Effect, Option } from "effect";
import { PlumbingLive } from "../utils/mounts.js";
import { twoNested } from "../utils/nested2.js";
import { gitRun } from "../utils/remotes.js";

layer(PlumbingLive)("MountPlumbing: no command in the consumer descends into a nested repository", (it) => {
	it.effect("control: a plain git status in the consumer fires both nested repositories' programs", () =>
		Effect.gen(function* () {
			const { consumer, fired, clear } = yield* twoNested;
			clear();
			gitRun(consumer, ["status", "--porcelain"]);
			assert.isAbove(fired().length, 0, "the arming works: raw status ran a nested program");
		}),
	);

	for (const label of ["inspect", "inspect --fetch", "mount", "update"] as const) {
		it.effect(`${label}: neither nested repository's program runs, for either spec`, () =>
			Effect.gen(function* () {
				const { plumbing, specA, specB, fired, clear } = yield* twoNested;
				clear();
				for (const spec of [specA, specB]) {
					if (label === "mount") yield* plumbing.mount(spec);
					else if (label === "update") yield* plumbing.update(spec);
					else yield* plumbing.inspect(spec, { fetch: label === "inspect --fetch" });
				}
				assert.deepStrictEqual(fired(), []);
			}),
		);
	}

	it.effect(
		"update stages a moved pin without running the nested repository's hooks (git add descends: control above)",
		() =>
			Effect.gen(function* () {
				const { plumbing, specA, subA, fired, clear } = yield* twoNested;
				yield* subA.push({ "a/new.md": "n\n" }, "more");
				clear();
				const out = yield* plumbing.update(specA);
				assert.strictEqual(
					out.action,
					"pinned",
					Option.getOrElse(out.detail, () => ""),
				);
				assert.deepStrictEqual(fired(), [], "the gitlink was staged and no nested program ran");
			}),
	);
});
