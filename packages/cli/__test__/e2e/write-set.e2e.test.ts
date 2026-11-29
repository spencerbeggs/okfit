// The write commands over a bundle set (multi-bundle slice 1, task 10): `verify`, `mv`, `stale` and
// `validate --fix` act on the one bundle that holds their target, and refuse a read-only one before any file changes.

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeSandbox, writeSeedInto } from "./utils/fixtures.js";
import { runOkfit } from "./utils/okfit.js";
import { TestPlatform } from "./utils/platform.js";
import { setProject } from "./utils/set.js";

/** A sandbox holding the scenario, with a git identity for `verify` (the actor is always your own). */
const scenario = (options?: { readonly sharedAccess?: "read" | "read-write" }) =>
	Effect.gen(function* () {
		const sandbox = yield* Effect.promise(() => makeSandbox());
		yield* Effect.promise(async () => {
			await writeSeedInto(sandbox.cwd, setProject(options));
			await writeFile(
				join(sandbox.env.HOME ?? "", ".gitconfig"),
				"[user]\n\tname = Ada Lovelace\n\temail = ada@example.com\n",
				"utf8",
			);
		});
		const env = { ...sandbox.env, GIT_CONFIG_SYSTEM: "/dev/null", OKFIT_NOW: "2026-10-01T00:00:00Z" };
		return {
			sandbox,
			env,
			run: (args: ReadonlyArray<string>) =>
				runOkfit(args, { cwd: sandbox.cwd, env }).pipe(Effect.provide(TestPlatform)),
		};
	}).pipe(Effect.provide(TestPlatform));

const read = (cwd: string, file: string) => Effect.promise(() => readFile(join(cwd, file), "utf8"));

describe("write commands over a bundle set", () => {
	it.effect("verify refuses a read-only bundle, by id with --bundle and by path, and writes nothing", () =>
		Effect.gen(function* () {
			const { sandbox, run } = yield* scenario({ sharedAccess: "read" });
			const before = yield* read(sandbox.cwd, "bundles/shared/kit/x.md");
			const byId = yield* run(["verify", "x", "--bundle", "kit"]);
			assert.strictEqual(byId.exitCode, 64, byId.stderr);
			assert.include(byId.stderr, 'Bundle "kit" is read-only');
			const byPath = yield* run(["verify", "bundles/shared/kit/x.md"]);
			assert.strictEqual(byPath.exitCode, 64, byPath.stderr);
			assert.include(byPath.stderr, 'Bundle "kit" is read-only');
			const json = yield* run(["verify", "x", "--bundle", "kit", "--format", "json"]);
			assert.strictEqual(json.exitCode, 64);
			assert.strictEqual(
				(JSON.parse(json.stdout) as { readonly error: { readonly tag: string } }).error.tag,
				"BundleReadOnlyError",
			);
			assert.strictEqual(yield* read(sandbox.cwd, "bundles/shared/kit/x.md"), before);

			// control: the project's own bundle is still writable beside the read-only checkout
			const own = yield* run(["verify", "idea"]);
			assert.strictEqual(own.exitCode, 0, own.stderr);
			assert.include(yield* read(sandbox.cwd, "okf/idea.md"), "human:ada");
		}),
	);

	it.effect("verify writes into the read-write bundle that holds the id", () =>
		Effect.gen(function* () {
			const { sandbox, run } = yield* scenario();
			const result = yield* run(["verify", "x"]);
			assert.strictEqual(result.exitCode, 0, result.stderr);
			assert.include(yield* read(sandbox.cwd, "bundles/shared/kit/x.md"), "human:ada");
			assert.notInclude(yield* read(sandbox.cwd, "okf/idea.md"), "human:ada");
		}),
	);

	it.effect(
		"--bundle must agree with a path argument, and a batch needs --bundle when several bundles are present",
		() =>
			Effect.gen(function* () {
				const { run } = yield* scenario();
				const disagree = yield* run(["verify", "bundles/shared/kit/x.md", "--bundle", "okf"]);
				assert.strictEqual(disagree.exitCode, 64);
				assert.include(
					disagree.stderr,
					"--bundle okf disagrees with bundles/shared/kit/x.md, which lies in bundle kit",
				);
				const mvDisagree = yield* run(["mv", "bundles/shared/kit/x.md", "y", "--bundle", "patterns"]);
				assert.strictEqual(mvDisagree.exitCode, 64);
				const batch = yield* run(["verify", "--all"]);
				assert.strictEqual(batch.exitCode, 64);
				assert.include(batch.stderr, "verify acts on one bundle; name it with --bundle (okf, private, kit, patterns)");
				const stale = yield* run(["stale"]);
				assert.strictEqual(stale.exitCode, 64);
				assert.include(stale.stderr, "stale acts on one bundle");
				const named = yield* run(["stale", "--bundle", "kit"]);
				assert.strictEqual(named.exitCode, 0, named.stderr);
			}),
	);

	it.effect("mv moves within the bundle that holds the concept and refuses a read-only one", () =>
		Effect.gen(function* () {
			const open = yield* scenario();
			const moved = yield* open.run(["mv", "x", "moved"]);
			assert.strictEqual(moved.exitCode, 0, moved.stderr);
			assert.include(yield* read(open.sandbox.cwd, "bundles/shared/kit/moved.md"), "type: Note");

			const closed = yield* scenario({ sharedAccess: "read" });
			const refused = yield* closed.run(["mv", "x", "moved", "--bundle", "kit"]);
			assert.strictEqual(refused.exitCode, 64, refused.stderr);
			assert.include(refused.stderr, 'Bundle "kit" is read-only');
			assert.include(yield* read(closed.sandbox.cwd, "bundles/shared/kit/x.md"), "type: Note");
			// a dry run writes nothing, so it is not refused
			const dry = yield* closed.run(["mv", "x", "moved", "--bundle", "kit", "--dry-run"]);
			assert.strictEqual(dry.exitCode, 0, dry.stderr);
		}),
	);

	it.effect("validate --fix refuses a read-only bundle before it writes", () =>
		Effect.gen(function* () {
			const closed = yield* scenario({ sharedAccess: "read" });
			const before = yield* read(closed.sandbox.cwd, "bundles/shared/kit/index.md");
			const refused = yield* closed.run(["validate", "--bundle", "kit", "--target", "0.3", "--fix"]);
			assert.strictEqual(refused.exitCode, 64, refused.stderr);
			assert.include(refused.stderr, 'Bundle "kit" is read-only');
			assert.strictEqual(yield* read(closed.sandbox.cwd, "bundles/shared/kit/index.md"), before);
			// control: a read-write bundle is fixed by the same command
			const open = yield* scenario();
			const fixed = yield* open.run(["validate", "--bundle", "kit", "--target", "0.3", "--fix"]);
			assert.notStrictEqual(fixed.exitCode, 64, fixed.stderr);
			assert.include(yield* read(open.sandbox.cwd, "bundles/shared/kit/index.md"), "okf_version");
		}),
	);
});
