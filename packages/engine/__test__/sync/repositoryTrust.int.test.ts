// The two trust levels okfit reads a bundle's repository under (R20). The consumer's own repository is read in the pin
// form of the kit's untrusted mode: an ordinary repository's own keys (a commit template, an editor extension's
// branch notes, a tool's own section) are read, programs stay pinned, and only an include directive or
// `core.sshCommand` is refused, named. A bundle that sits in a declared checkout gets the kit's strict allow-list back
// around the same reads (`checkoutReads`), so the same keys refuse it. Real git in temp directories, under the kit's
// `GitFixture` environment.

import { assert, describe, layer } from "@effect/vitest";
import { Git } from "@effected/git";
import { GitFixture } from "@effected/git/testing";
import { OkfitConfig } from "@okfit/core";
import { GitHistory, inConsumerRepository } from "@okfit/profiles";
import { Effect, FileSystem, Layer, Option, Path } from "effect";
import { checkoutReads } from "../../src/config/checkoutReads.js";
import { planSync } from "../../src/sync/run.js";
import { entryOf } from "../utils/entry.js";
import { GitFixtureLayer } from "../utils/spawns.js";

const CONCEPT = "---\ntype: Module\ntitle: A\ngenerated:\n  by: human:ada\n---\n\n# A\n";
const TrustLayer = Layer.mergeAll(GitHistory.layer).pipe(Layer.provideMerge(GitFixtureLayer));

/** Keys an ordinary repository carries that the kit's strict allow-list refuses and its pins leave alone. */
const ORDINARY: ReadonlyArray<readonly [string, string]> = [
	["commit.template", ".gitmessage"],
	["branch.main.github-pr-owner-number", "o#r#1"],
	["savvy.installlifecyclescripts", "true"],
];

/** A committed repository with the bundle `okf/` (one unstamped concept) and `keys` in its own local config. */
const repoWith = (keys: ReadonlyArray<readonly [string, string]>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const repo = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "okfit-trust-" }));
		yield* fs.makeDirectory(path.join(repo, "okf"));
		yield* fs.writeFileString(path.join(repo, "okf", "a.md"), CONCEPT);
		yield* GitFixture.git(repo, ["init", "-q", "-b", "main"]);
		yield* GitFixture.git(repo, ["add", "-A"]);
		yield* GitFixture.git(repo, ["commit", "-q", "-m", "seed"]);
		for (const [key, value] of keys) yield* GitFixture.git(repo, ["config", "--local", key, value]);
		return { repo, bundleRoot: path.join(repo, "okf") };
	});

/** The generated-mode plan, which walks the unstamped concept's history: every read runs in the bundle's repository. */
const plan = (bundleRoot: string, checkout: Option.Option<string>) =>
	planSync({
		bundleRoot,
		config: OkfitConfig.DEFAULTS,
		modes: new Set(["generated"]),
		dryRun: true,
		entry: entryOf(bundleRoot, "read-write", { checkout }),
	});

layer(TrustLayer)("the consumer's repository is read in pin mode, a declared checkout strictly", (it) => {
	it.effect(
		"an ordinary repository's own keys: the consumer's plan reads it, a checkout's is refused naming them",
		() =>
			Effect.gen(function* () {
				const { bundleRoot } = yield* repoWith(ORDINARY);
				const consumer = yield* plan(bundleRoot, Option.none());
				assert.deepStrictEqual(consumer.result.generated.written, ["a"], "the concept was walked and stamped");
				// The control: the same plan for a bundle in a declared checkout runs under the strict allow-list.
				const refused = yield* Effect.flip(plan(bundleRoot, Option.some("kb")));
				assert.strictEqual(refused._tag, "GitCommandError");
				if (refused._tag === "GitCommandError") {
					assert.strictEqual(refused.reason, "repository-config");
					assert.deepStrictEqual([...(refused.keys ?? [])], ORDINARY.map(([key]) => key).sort());
				}
			}),
	);

	it.effect("an include directive in the consumer's repository is refused even in pin mode, the key named", () =>
		Effect.gen(function* () {
			const { bundleRoot } = yield* repoWith([...ORDINARY, ["include.path", "/nowhere/extra.cfg"]]);
			const refused = yield* Effect.flip(plan(bundleRoot, Option.none()));
			assert.strictEqual(refused._tag, "GitCommandError");
			if (refused._tag === "GitCommandError") {
				assert.strictEqual(refused.kind, "refused");
				assert.strictEqual(refused.reason, "repository-config");
				assert.deepStrictEqual([...(refused.keys ?? [])], ["include.path"]);
				assert.include(refused.message, "include.path");
				assert.notInclude(refused.message, "/nowhere/extra.cfg", "a value is never printed");
			}
		}),
	);
});

describe("checkoutReads", () => {
	layer(TrustLayer)((it) => {
		it.effect("restores the allow-list around a pin read only for a bundle in a declared checkout", () =>
			Effect.gen(function* () {
				const git = yield* Git;
				const { repo } = yield* repoWith(ORDINARY);
				const read = git.configList(repo, { scope: "local" }).pipe(inConsumerRepository);
				const none = yield* read.pipe(checkoutReads(entryOf(repo, "read-write")));
				assert.isAbove(none.length, 0, "the pin read alone succeeds");
				const declared = yield* Effect.flip(
					read.pipe(checkoutReads(entryOf(repo, "read-write", { checkout: Option.some("kb") }))),
				);
				assert.strictEqual(declared._tag === "GitCommandError" ? declared.reason : declared._tag, "repository-config");
				assert.isAbove(
					yield* read.pipe(
						checkoutReads(undefined),
						Effect.map((entries) => entries.length),
					),
					0,
				);
			}),
		);
	});
});
