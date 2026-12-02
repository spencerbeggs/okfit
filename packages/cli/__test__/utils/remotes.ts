// A copy of packages/engine/__test__/utils/remotes.ts (test helpers never cross packages): the isolated git
// environment and the kit's `GitFixture.makeRemote` with its platform provided, for the bundles e2e suite.
import { execFile, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import type { GitFixtureError, LocalRemote } from "@effected/git/testing";
import { GitFixture } from "@effected/git/testing";
import type { Scope } from "effect";
import { Effect } from "effect";

/**
 * The environment every git process in the mount suites runs under: the host's own `GIT_*` and proxy variables are
 * dropped, then the kit's `GitFixture.env` (global and system config ignored, a fixed identity and date, prompts off,
 * the `file` transport allowed for submodules, `main` as the initial branch, ssh that reads no host config) is laid
 * over what remains, so `PATH` and the rest of the host's environment still reach git.
 */
/**
 * A user-scope git config that rewrites `https://example.invalid/<absolute path>` to `file:///<absolute path>` (a copy
 * of the engine's, test helpers never cross packages). The kit's untrusted mode refuses a checkout whose own
 * `remote.<n>.url` is local, so a fixture checkout names its remote by the network-looking address ({@link networkUrl})
 * and git reaches the bare repository through this rewrite, the user's own config, which no allow-list holds.
 */
export const REWRITE_CONFIG = fileURLToPath(new URL("../fixtures/git/network-rewrite.gitconfig", import.meta.url));

/** The network-looking address of a local repository (a path or a `file://` URL) that {@link REWRITE_CONFIG} maps back. */
export const networkUrl = (local: string): string =>
	`https://example.invalid${local.startsWith("file://") ? fileURLToPath(local) : local}`;

export const gitEnv: Record<string, string> = {
	...Object.fromEntries(
		Object.entries(process.env).filter((entry): entry is [string, string] => {
			const [key, value] = entry;
			return value !== undefined && !key.startsWith("GIT_") && !/^(http|https|all)_proxy$/i.test(key);
		}),
	),
	...GitFixture.env,
	GIT_CONFIG_GLOBAL: REWRITE_CONFIG,
};

/** What one git process did. */
export interface GitResult {
	readonly status: number | null;
	readonly stdout: string;
	readonly stderr: string;
}

/** Options for one git process. */
export interface GitOptions {
	readonly env?: Record<string, string>;
	readonly timeout?: number;
}

/** Runs git (never throws on a non-zero exit; a timeout shows as a null status). */
export const gitRun = (cwd: string, args: ReadonlyArray<string>, options: GitOptions = {}): GitResult => {
	const result = spawnSync("git", [...args], {
		cwd,
		env: { ...gitEnv, ...options.env },
		encoding: "utf8",
		timeout: options.timeout ?? 20_000,
	});
	return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};

/** The asynchronous {@link gitRun}, for tests that serve something from this same process while git runs. */
export const gitRunAsync = (cwd: string, args: ReadonlyArray<string>, options: GitOptions = {}): Promise<GitResult> =>
	new Promise((resolve) => {
		execFile(
			"git",
			[...args],
			{ cwd, env: { ...gitEnv, ...options.env }, encoding: "utf8", timeout: options.timeout ?? 20_000 },
			(error, stdout, stderr) => {
				const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
				resolve({ status: code, stdout, stderr });
			},
		);
	});

/** Runs git and returns stdout minus its trailing newline (leading blanks, which porcelain output uses, are kept), throwing on a non-zero exit. */
export const gitOut = (cwd: string, args: ReadonlyArray<string>, options: GitOptions = {}): string => {
	const result = gitRun(cwd, args, options);
	if (result.status !== 0) {
		throw new Error(`git ${args.join(" ")} (in ${cwd}) exited ${String(result.status)}: ${result.stderr}`);
	}
	return result.stdout.trimEnd();
};

/**
 * A bare repository plus the means to add commits to it: the kit's `LocalRemote`, with `url` its network-looking
 * address ({@link networkUrl}) and `fileUrl` the `file://` URL the kit made.
 */
export type Remote = Omit<LocalRemote, "push"> & {
	readonly fileUrl: string;
	readonly push: (...args: Parameters<LocalRemote["push"]>) => Effect.Effect<string, GitFixtureError | Error>;
};

/**
 * The kit's `GitFixture.makeRemote` with its platform (`NodeServices.layer`) already provided, so a test body keeps
 * only the `Scope` the remote's seed directories are removed with. One local difference: a push that changes nothing
 * fails with a message naming the branch (the kit's `empty-commit` error names the git step).
 */
export const makeRemote = (
	dir: string,
	files: Record<string, string>,
	options: { readonly name?: string } = {},
): Effect.Effect<Remote, GitFixtureError, Scope.Scope> =>
	GitFixture.makeRemote(dir, files, options).pipe(
		Effect.provide(NodeServices.layer),
		Effect.map((remote) => ({
			...remote,
			url: networkUrl(remote.url),
			fileUrl: remote.url,
			push: (pushed, message, pushOptions) =>
				remote
					.push(pushed, message, pushOptions)
					.pipe(
						Effect.mapError((error) =>
							error.code === "empty-commit"
								? new Error(`makeRemote push "${message}" changes nothing on branch ${pushOptions?.branch ?? "main"}`)
								: error,
						),
					),
		})),
	);
