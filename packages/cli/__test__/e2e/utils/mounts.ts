import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GitFixture } from "@effected/git/testing";
import { BundlesEnvelope } from "@okfit/engine";
import { Effect, Schema } from "effect";
import { REWRITE_CONFIG, gitEnv } from "../../utils/remotes.js";
import { snapshot } from "./escape.js";
import type { Sandbox } from "./fixtures.js";
import type { OkfitRun } from "./okfit.js";
import { runOkfit } from "./okfit.js";
import { TestPlatform } from "./platform.js";

/** The sandbox's environment with git isolated from the developer's own config (global, system, identity, proxies). */
export const isolatedEnv = (
	sandbox: Sandbox,
	extra: Readonly<Record<string, string>> = {},
): Record<string, string> => ({
	...sandbox.env,
	...GitFixture.env,
	// The user scope is the network rewrite, so a checkout wired to its network-looking address reaches its bare remote.
	GIT_CONFIG_GLOBAL: REWRITE_CONFIG,
	...extra,
});

/** Runs the built bin in the sandbox under {@link isolatedEnv}. */
export const run = (
	sandbox: Sandbox,
	args: ReadonlyArray<string>,
	extra: Readonly<Record<string, string>> = {},
): Effect.Effect<OkfitRun, unknown> =>
	runOkfit(args, { cwd: sandbox.cwd, env: isolatedEnv(sandbox, extra) }).pipe(Effect.provide(TestPlatform));

/** The envelope a `--format json` run printed, decoded through the engine's own schema. */
export const envelopeOf = (result: OkfitRun): BundlesEnvelope =>
	Schema.decodeUnknownSync(BundlesEnvelope)(JSON.parse(result.stdout));

/** A tracked-or-not working tree's bytes, `.git` left out: what "nothing changed" means for a checkout. */
export const workTree = async (dir: string): Promise<Record<string, string>> =>
	Object.fromEntries(Object.entries(await snapshot(dir)).filter(([key]) => key !== ".git" && !key.startsWith(".git/")));

/** HEAD, the status and the working tree of one checkout. */
export const checkoutState = async (dir: string) => ({
	head: git(dir, ["rev-parse", "HEAD"]),
	status: git(dir, ["status", "--porcelain"]),
	tree: await workTree(dir),
});

/** `git <args>` in `dir` under the isolated environment; stdout without its trailing newline. */
export const git = (dir: string, args: ReadonlyArray<string>): string =>
	execFileSync("git", [...args], {
		cwd: dir,
		env: gitEnv,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trimEnd();

/** One git process the traced bin started: where it ran and what it was given. */
export interface TracedGit {
	readonly cwd: string;
	readonly args: ReadonlyArray<string>;
}

/**
 * A `git` that records its working directory and arguments and then runs the real git. Put its directory first on the
 * spawned bin's `PATH` and every git process the bin starts is in the trace file (git's own helper processes find
 * their siblings by exec path and are not: this is the child-process hook for what the bin itself runs).
 */
export const makeGitTracer = async (root: string) => {
	const dir = join(root, "trace-bin");
	await mkdir(dir, { recursive: true });
	const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
	const script = [
		"#!/bin/sh",
		'{ printf "CWD\\t%s\\n" "$PWD"; for a in "$@"; do printf "ARG\\t%s\\n" "$a"; done; printf "END\\n"; } >> "$OKFIT_GIT_TRACE"',
		`exec ${JSON.stringify(real)} "$@"`,
		"",
	].join("\n");
	await writeFile(join(dir, "git"), script);
	await chmod(join(dir, "git"), 0o755);
	let counter = 0;
	return {
		/** Runs the bin with the tracer first on PATH; returns the run and every git process it started. */
		traced: (sandbox: Sandbox, args: ReadonlyArray<string>) =>
			Effect.gen(function* () {
				counter += 1;
				const file = join(root, `trace-${String(counter)}.log`);
				yield* Effect.promise(() => writeFile(file, ""));
				const result = yield* run(sandbox, args, {
					PATH: `${dir}:${sandbox.env.PATH ?? ""}`,
					OKFIT_GIT_TRACE: file,
				});
				const text = yield* Effect.promise(() => readFile(file, "utf8"));
				const spawns: Array<TracedGit> = text
					.split("END\n")
					.filter((record) => record.trim() !== "")
					.map((record) => {
						const lines = record.split("\n").filter((line) => line !== "");
						return {
							cwd: (lines.find((line) => line.startsWith("CWD\t")) ?? "").slice(4),
							args: lines.filter((line) => line.startsWith("ARG\t")).map((line) => line.slice(4)),
						};
					});
				return { result, spawns };
			}),
	};
};

/** Whether a traced git process ran in, or was handed, a path at or under `dir`. */
export const touches = (spawns: ReadonlyArray<TracedGit>, dir: string): boolean =>
	spawns.some((spawn) =>
		[spawn.cwd, ...spawn.args].some((text) => text === dir || text.startsWith(`${dir}/`) || text.includes(`=${dir}`)),
	);
