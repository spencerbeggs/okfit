/**
 * @module-tag e2e
 */

// `okfit context --format json` over a writable checkout whose repository declares `[contribute]`: the contribution
// rules are reported, and with no GitHub token the live rules are `not-checked` and the command still succeeds, fast.
// The sandbox has a fresh HOME and no `GH_TOKEN`, so nothing reaches the network.

import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeRemote } from "../utils/remotes.js";
import { makeSandbox } from "./utils/fixtures.js";
import { git, run } from "./utils/mounts.js";
import { OWN_CONFIG, note } from "./utils/set.js";

describe("okfit context: contribution rules", () => {
	it.effect("a writable checkout with [contribute] reports its flow, signing and not-checked rules, quickly", () =>
		Effect.gen(function* () {
			const sandbox = yield* Effect.promise(() => makeSandbox("okfit-context-submit-"));
			const remote = yield* makeRemote(
				join(dirname(sandbox.cwd), "remotes"),
				{
					"okfit.toml": '[bundle_set]\ndiscover = ["*/okfit.toml"]\n\n[contribute]\nflow = "push"\n',
					"alpha/okfit.toml": OWN_CONFIG,
					"alpha/index.md": "# Index\n",
					"alpha/a.md": note(),
				},
				{ name: "kb" },
			);
			yield* Effect.promise(async () => {
				await writeFile(
					join(sandbox.cwd, "okfit.toml"),
					`repo = "acme/app"\n\n[checkouts.kb]\nrepo = "acme/kb"\nurl = "${remote.url}"\npath = "kb"\nkind = "clone"\naccess = "read-write"\n`,
				);
				await writeFile(join(sandbox.cwd, ".gitignore"), "kb/\n");
				git(sandbox.cwd, ["init", "-q", "-b", "main"]);
				git(sandbox.cwd, ["add", "-A"]);
				git(sandbox.cwd, ["commit", "-qm", "consumer"]);
			});
			const mounted = yield* run(sandbox, ["bundles", "mount"]);
			assert.strictEqual(mounted.exitCode, 0, mounted.stderr);

			const started = Date.now();
			const result = yield* run(sandbox, ["context", "--format", "json"]);
			assert.strictEqual(result.exitCode, 0, `${result.stdout}${result.stderr}`);
			const envelope = JSON.parse(result.stdout) as {
				checkouts: ReadonlyArray<{ name: string; submit?: unknown }>;
			};
			const byName = new Map(envelope.checkouts.map((entry) => [entry.name, entry]));
			assert.deepStrictEqual(byName.get("kb")?.submit, {
				flow: "push",
				sign: false,
				rules: "not-checked",
				mismatches: [],
			});
			assert.isBelow(Date.now() - started, 15_000);
		}),
	);
});
