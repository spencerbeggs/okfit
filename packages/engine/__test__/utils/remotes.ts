import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect } from "effect";

const GIT_CONFIG: ReadonlyArray<readonly [string, string]> = [
	["protocol.file.allow", "always"],
	["commit.gpgsign", "false"],
	["init.defaultBranch", "main"],
	["advice.detachedHead", "false"],
];

// Requires git >= 2.32 (GIT_CONFIG_GLOBAL).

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
			return value !== undefined && !key.startsWith("GIT_") && !/^(http|https|all)_proxy$/i.test(key);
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
	NO_PROXY: "*",
	no_proxy: "*",
	// ssh must not read the host's ~/.ssh/config or known_hosts, and must never prompt.
	GIT_SSH_COMMAND:
		"ssh -F /dev/null -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=5",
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

const writeFiles = (root: string, files: Record<string, string>): void => {
	for (const [path, content] of Object.entries(files)) {
		const target = join(root, path);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, content);
	}
};

/** Options for {@link Remote.push}. */
export interface PushOptions {
	/** The branch to commit to; created from `main` when it does not exist yet. Default `main`. */
	readonly branch?: string;
	/** Files (relative paths) to delete in the same commit. */
	readonly remove?: ReadonlyArray<string>;
}

/** A bare repository reached by a `file://` URL, plus the means to add commits to it. */
export interface Remote {
	/** The `file://` URL of the bare repository. */
	readonly url: string;
	/** The commit the fixture was created with. */
	readonly seedHead: string;
	/** The current tip of `branch` (default `main`) in the remote. */
	readonly head: (branch?: string) => Effect.Effect<string>;
	/**
	 * Writes `files` (and deletes `options.remove`), commits with `message` on `options.branch`, pushes, and
	 * returns the new SHA. Fails with a message naming the branch when the commit would change nothing.
	 */
	readonly push: (
		files: Record<string, string>,
		message: string,
		options?: PushOptions,
	) => Effect.Effect<string, Error>;
}

/**
 * Builds `<dir>/<name>.git` (bare, branch `main`) holding `files` in one commit; `name` defaults to `remote`,
 * so several remotes can share one directory. Commits are made in a work tree at `<dir>/<name>-seed` and
 * pushed over the `file` transport.
 */
export const makeRemote = (
	dir: string,
	files: Record<string, string>,
	options: { readonly name?: string } = {},
): Effect.Effect<Remote> =>
	Effect.sync(() => {
		const name = options.name ?? "remote";
		const bare = join(dir, `${name}.git`);
		const seed = join(dir, `${name}-seed`);
		mkdirSync(seed, { recursive: true });
		gitOut(dir, ["init", "-q", "--bare", bare]);
		gitOut(seed, ["init", "-q"]);
		const url = `file://${bare}`;
		gitOut(seed, ["remote", "add", "origin", url]);
		writeFiles(seed, files);
		gitOut(seed, ["add", "-A"]);
		gitOut(seed, ["commit", "-q", "-m", "seed"]);
		gitOut(seed, ["push", "-q", "origin", "main"]);
		const tip = (branch: string) => gitOut(bare, ["rev-parse", `refs/heads/${branch}`]);
		return {
			url,
			seedHead: gitOut(seed, ["rev-parse", "HEAD"]),
			head: (branch = "main") => Effect.sync(() => tip(branch)),
			push: (more, message, pushOptions = {}) => {
				const branch = pushOptions.branch ?? "main";
				const exists = gitRun(seed, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`]).status === 0;
				if (exists) gitOut(seed, ["checkout", "-q", branch]);
				else gitOut(seed, ["checkout", "-q", "-b", branch, "main"]);
				writeFiles(seed, more);
				for (const path of pushOptions.remove ?? []) rmSync(join(seed, path), { force: true });
				gitOut(seed, ["add", "-A"]);
				if (gitOut(seed, ["status", "--porcelain"]) === "") {
					return Effect.fail(new Error(`makeRemote push "${message}" changes nothing on branch ${branch}`));
				}
				gitOut(seed, ["commit", "-q", "-m", message]);
				gitOut(seed, ["push", "-q", "origin", branch]);
				return Effect.succeed(gitOut(seed, ["rev-parse", "HEAD"]));
			},
		};
	});
