import { Git } from "@effected/git";
import type { GitSpawn } from "@effected/git/testing";
import { GitFixture } from "@effected/git/testing";
import { Effect, FileSystem, Layer, Path } from "effect";
import { GitFixtureRewrite } from "./network.js";
import { TestPlatform } from "./platform.js";

/** Real `Git`, `GitHistory`-free, under the kit's isolated fixture environment, with a real platform. */
export const GitFixtureLayer = Layer.mergeAll(Git.layer, GitFixtureRewrite).pipe(Layer.provideMerge(TestPlatform));

/**
 * A repository at `<dir>/<name>` holding `files` in one commit (paths relative to the repository root), whose own
 * config will run `<dir>/<name>.hook.sh` as its fsmonitor program: the hook appends to `marker`. The hook is armed
 * LAST, so the setup's own git calls never run it; `marker` is absent when this returns.
 */
export const hookedRepo = (dir: string, name: string, files: Readonly<Record<string, string>>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const repo = path.join(dir, name);
		yield* fs.makeDirectory(repo, { recursive: true });
		yield* GitFixture.git(repo, ["init", "-q"]);
		for (const [rel, text] of Object.entries(files)) {
			yield* fs.makeDirectory(path.dirname(path.join(repo, rel)), { recursive: true });
			yield* fs.writeFileString(path.join(repo, rel), text);
		}
		yield* GitFixture.git(repo, ["add", "-A"]);
		yield* GitFixture.git(repo, ["commit", "-q", "-m", "seed"]);
		const marker = path.join(dir, `${name}.marker`);
		const hook = path.join(dir, `${name}.hook.sh`);
		yield* fs.writeFileString(hook, `#!/bin/sh\nprintf ran >> '${marker}'\n`);
		yield* fs.chmod(hook, 0o755);
		return { repo, marker, hook, arm: GitFixture.git(repo, ["config", "core.fsmonitor", hook]) };
	});

/** The spawns the code under test made itself: git's own child processes (a submodule's status, a re-run builtin) left out. */
export const ownSpawns = (spawns: ReadonlyArray<GitSpawn>): ReadonlyArray<GitSpawn> =>
	spawns.filter((spawn) => !spawn.child);

/** The value a spawn ran with for a config key `GitFixture.recordSpawns` was asked for (the last entry is the one in force). */
export const effectiveConfig = (spawn: GitSpawn, key: string): string | undefined =>
	spawn.config.filter((entry) => entry.key.toLowerCase() === key).at(-1)?.value;

/** The config key `GitFixture.recordSpawns` must be asked for to tell a spawn in untrusted mode from one without. */
export const MODE_KEYS: ReadonlyArray<string> = ["core.fsmonitor"];

/** Whether a recorded spawn ran in untrusted mode: its effective `core.fsmonitor` is `false`, however the mode set it. */
export const isUntrusted = (spawn: GitSpawn): boolean => effectiveConfig(spawn, "core.fsmonitor") === "false";

/** The git subcommand of a recorded spawn (the first word after `git` and any `-c key=value` pairs). */
export const subcommand = (spawn: GitSpawn): string => {
	let index = 1;
	while (spawn.argv[index] === "-c") index += 2;
	return spawn.argv[index] ?? "";
};
