import { Git } from "@effected/git";
import { GitFixture } from "@effected/git/testing";
import { Effect, FileSystem, Layer, Path } from "effect";
import { TestPlatform } from "./platform.js";

/** Real `Git`, `GitHistory`-free, under the kit's isolated fixture environment, with a real platform. */
export const GitFixtureLayer = Layer.mergeAll(Git.layer, GitFixture.layer).pipe(Layer.provideMerge(TestPlatform));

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

/**
 * Runs `program` with git's trace2 event log on, and returns its result with the argv of every top-level git process
 * it spawned (git's own child processes carry a `/` in their session id and are left out). Untrusted mode puts
 * `-c core.fsmonitor=false` in front of the argv, so an argv without it ran under the repository's own config.
 */
export const traced = <A, E, R>(dir: string, program: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const file = path.join(dir, `trace-${Math.random().toString(36).slice(2)}.json`);
		const result = yield* program.pipe(Git.withRunOptions({ env: { GIT_TRACE2_EVENT: file } }));
		const text = (yield* fs.exists(file)) ? yield* fs.readFileString(file) : "";
		const spawns: Array<ReadonlyArray<string>> = [];
		for (const line of text.split("\n")) {
			if (line === "") continue;
			const event = JSON.parse(line) as {
				readonly event: string;
				readonly sid: string;
				readonly argv?: ReadonlyArray<string>;
			};
			if (event.event === "start" && !event.sid.includes("/") && event.argv !== undefined) spawns.push(event.argv);
		}
		return { result, spawns };
	});

/** Whether a traced spawn ran in untrusted mode. */
export const isUntrusted = (argv: ReadonlyArray<string>): boolean => argv.includes("core.fsmonitor=false");

/** The git subcommand of a traced argv (the first word after `git` and any `-c key=value` pairs). */
export const subcommand = (argv: ReadonlyArray<string>): string => {
	let index = 1;
	while (argv[index] === "-c") index += 2;
	return argv[index] ?? "";
};
