import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect } from "effect";

const GIT_CONFIG: ReadonlyArray<readonly [string, string]> = [
	["protocol.file.allow", "always"],
	["commit.gpgsign", "false"],
	["init.defaultBranch", "main"],
	["advice.detachedHead", "false"],
];

/**
 * The environment every git process in the mount suites runs under: the host's own
 * `GIT_*` variables are dropped, global and system config are ignored, the committer
 * identity is fixed, prompts are off, and per-command config (the `file` transport
 * allowed for submodules, no signing, `main` as the initial branch) travels through
 * `GIT_CONFIG_COUNT` so it reaches the child processes git spawns itself.
 */
export const gitEnv: Record<string, string> = {
	...Object.fromEntries(
		Object.entries(process.env).filter((entry): entry is [string, string] => {
			const [key, value] = entry;
			return value !== undefined && !key.startsWith("GIT_");
		}),
	),
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_TERMINAL_PROMPT: "0",
	GIT_AUTHOR_NAME: "Ada",
	GIT_AUTHOR_EMAIL: "ada@example.com",
	GIT_COMMITTER_NAME: "Ada",
	GIT_COMMITTER_EMAIL: "ada@example.com",
	LC_ALL: "C",
	GIT_CONFIG_COUNT: String(GIT_CONFIG.length),
	...Object.fromEntries(
		GIT_CONFIG.flatMap(([key, value], i) => [
			[`GIT_CONFIG_KEY_${i}`, key],
			[`GIT_CONFIG_VALUE_${i}`, value],
		]),
	),
};

/** What one git process did. */
export interface GitResult {
	readonly status: number | null;
	readonly stdout: string;
	readonly stderr: string;
}

/** Runs git (never throws on a non-zero exit; a timeout shows as a null status). */
export const gitRun = (
	cwd: string,
	args: ReadonlyArray<string>,
	options: { readonly env?: Record<string, string>; readonly timeout?: number } = {},
): GitResult => {
	const result = spawnSync("git", [...args], {
		cwd,
		env: { ...gitEnv, ...options.env },
		encoding: "utf8",
		timeout: options.timeout ?? 20_000,
	});
	return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};

/** The asynchronous {@link gitRun}, for tests that serve something from this same process while git runs. */
export const gitRunAsync = (
	cwd: string,
	args: ReadonlyArray<string>,
	options: { readonly env?: Record<string, string>; readonly timeout?: number } = {},
): Promise<GitResult> =>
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
export const gitOut = (cwd: string, args: ReadonlyArray<string>, env?: Record<string, string>): string => {
	const result = gitRun(cwd, args, env === undefined ? {} : { env });
	if (result.status !== 0) {
		throw new Error(`git ${args.join(" ")} (in ${cwd}) exited ${String(result.status)}: ${result.stderr}`);
	}
	return result.stdout.trimEnd();
};

const writeFiles = (root: string, files: Record<string, string>): void => {
	for (const [path, content] of Object.entries(files)) {
		const target = join(root, path);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, content);
	}
};

/** A bare repository reached by a `file://` URL, plus the means to add commits to it. */
export interface Remote {
	/** The `file://` URL of the bare repository. */
	readonly url: string;
	/** The commit the fixture was created with. */
	readonly head: string;
	/** Writes `files` into the remote's `main`, commits with `message`, and returns the new SHA. */
	readonly push: (files: Record<string, string>, message: string) => Effect.Effect<string>;
}

/**
 * Builds `<dir>/remote.git` (bare, branch `main`) holding `files` in one commit. Commits
 * are made in a work tree at `<dir>/seed` and pushed over the `file` transport.
 */
export const makeRemote = (dir: string, files: Record<string, string>): Effect.Effect<Remote> =>
	Effect.sync(() => {
		const bare = join(dir, "remote.git");
		const seed = join(dir, "seed");
		mkdirSync(seed, { recursive: true });
		gitOut(dir, ["init", "-q", "--bare", bare]);
		gitOut(seed, ["init", "-q"]);
		const url = `file://${bare}`;
		gitOut(seed, ["remote", "add", "origin", url]);
		writeFiles(seed, files);
		gitOut(seed, ["add", "-A"]);
		gitOut(seed, ["commit", "-q", "-m", "seed"]);
		gitOut(seed, ["push", "-q", "origin", "main"]);
		return {
			url,
			head: gitOut(seed, ["rev-parse", "HEAD"]),
			push: (more, message) =>
				Effect.sync(() => {
					writeFiles(seed, more);
					gitOut(seed, ["add", "-A"]);
					gitOut(seed, ["commit", "-q", "-m", message]);
					gitOut(seed, ["push", "-q", "origin", "main"]);
					return gitOut(seed, ["rev-parse", "HEAD"]);
				}),
		};
	});
