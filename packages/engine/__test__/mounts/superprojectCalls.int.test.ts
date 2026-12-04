/**
 * @module-tag int
 */

// Which commands in the CONSUMER's repository descend into a nested repository and run its programs. okfit's own
// superproject-side calls must all be on the quiet side; the descending ones are named here so the list is a fact, not
// a memory.

import { assert, layer } from "@effect/vitest";
import { Git } from "@effected/git";
import { Effect } from "effect";
import { PlumbingLive } from "../utils/mounts.js";
import { twoNested } from "../utils/nested2.js";
import { gitRun } from "../utils/remotes.js";

const CALLS: ReadonlyArray<readonly [string, ReadonlyArray<string>, boolean]> = [
	["status", ["status", "--porcelain"], true],
	["diff --name-only (worktree)", ["diff", "--name-only"], true],
	[
		"diff.ignoreSubmodules=all diff --name-only (as sync runs it)",
		["-c", "diff.ignoreSubmodules=all", "diff", "--name-only"],
		false,
	],
	["diff --cached --name-only", ["diff", "--cached", "--name-only"], false],
	["submodule status", ["submodule", "status"], false],
	["ls-files -s", ["ls-files", "-s"], false],
	[
		"ls-files --others --ignored (init's gitignore check)",
		["ls-files", "--others", "--ignored", "--exclude-standard", "--directory"],
		false,
	],
	["ls-files -u", ["ls-files", "-u"], false],
	["add <gitlink path>", ["add", "vendor/a"], true],
	["rev-parse HEAD:<path>", ["rev-parse", "HEAD:vendor/a"], false],
	["rev-parse --git-dir", ["rev-parse", "--absolute-git-dir"], false],
	["config --get", ["config", "--get", "remote.origin.url"], false],
	["symbolic-ref / rev-parse --abbrev-ref HEAD", ["rev-parse", "--abbrev-ref", "HEAD"], false],
];

layer(PlumbingLive)("the consumer's repository: which commands run a nested repository's programs", (it) => {
	for (const [label, args, descends] of CALLS) {
		it.effect(`${label}: ${descends ? "descends (okfit never runs it)" : "does not descend"}`, () =>
			Effect.gen(function* () {
				const { consumer, fired, clear } = yield* twoNested;
				clear();
				const result = gitRun(consumer, args);
				assert.strictEqual(result.status, 0, result.stderr);
				assert.strictEqual(fired().length > 0, descends, `${label}: ${fired().join(",")}`);
			}),
		);
	}

	it.effect("the kit members okfit calls in the consumer's repository fire no nested program", () =>
		Effect.gen(function* () {
			const { consumer, fired, clear } = yield* twoNested;
			const git = yield* Git;
			clear();
			yield* git.operationInProgress(consumer);
			yield* git.submoduleUrlBase(consumer);
			yield* git.unstagedChanges(consumer, { ignoreSubmodules: "all" });
			assert.deepStrictEqual(fired(), []);
		}),
	);

	it.effect(
		"add <gitlink path> with the hooks and fsmonitor switched off for the call does not fire a nested program",
		() =>
			Effect.gen(function* () {
				const { consumer, fired, clear } = yield* twoNested;
				const git = yield* Git;
				clear();
				yield* git
					.add(consumer, ["vendor/a"])
					.pipe(Git.withRunOptions({ config: { "core.hooksPath": "/dev/null", "core.fsmonitor": "false" } }));
				assert.deepStrictEqual(fired(), []);
			}),
	);
});
