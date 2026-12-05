import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";

/**
 * The environment every git this test file runs, and the server it drives, inherits: no host or system config (a
 * scratch global file, never the real one), file transport only, no prompts. Restored when the scope closes.
 */
export const scratchGitEnv = Effect.acquireRelease(
	Effect.sync(() => {
		const scratch = mkdtempSync(join(tmpdir(), "okfit-lsp-gitenv-"));
		const global = join(scratch, "gitconfig");
		writeFileSync(global, "");
		const set = {
			GIT_CONFIG_GLOBAL: global,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_ALLOW_PROTOCOL: "file",
			GIT_TERMINAL_PROMPT: "0",
			LC_ALL: "C",
		};
		const before = Object.fromEntries(Object.keys(set).map((key) => [key, process.env[key]]));
		Object.assign(process.env, set);
		return before;
	}),
	(before) =>
		Effect.sync(() => {
			for (const [key, value] of Object.entries(before)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}),
);

/** Runs git in `cwd` under the scratch environment and returns its trimmed output. */
export const git = (cwd: string, args: ReadonlyArray<string>): string =>
	execFileSync("git", [...args], {
		cwd,
		stdio: "pipe",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "t",
			GIT_AUTHOR_EMAIL: "t@example.com",
			GIT_COMMITTER_NAME: "t",
			GIT_COMMITTER_EMAIL: "t@example.com",
		},
	})
		.toString()
		.trim();

/** A fresh directory outside every sandbox: where the armed programs write their marker files. */
export const makeMarkerDir = (): string => join(mkdtempSync(join(tmpdir(), "okfit-lsp-markers-")), "markers");

/**
 * Makes `repo` a git repository holding what it already contains in one commit, then arms its own config:
 * `core.fsmonitor` and `core.hooksPath` (every common hook) name scripts that append to a file under `markers`. The
 * arming comes last, so the setup's own git calls never run a program; `markers` is empty when this returns.
 */
export const armCheckout = (repo: string, markers: string): void => {
	mkdirSync(markers, { recursive: true });
	git(repo, ["-c", "init.defaultBranch=main", "init", "-q"]);
	git(repo, ["add", "-A"]);
	git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "seed"]);
	const fsmonitor = join(markers, "..", "fsmonitor.sh");
	writeFileSync(fsmonitor, `#!/bin/sh\nprintf ran >> '${join(markers, "fsmonitor")}'\n`);
	chmodSync(fsmonitor, 0o755);
	const hooks = join(markers, "..", "hooks");
	mkdirSync(hooks, { recursive: true });
	for (const hook of [
		"pre-commit",
		"commit-msg",
		"post-commit",
		"post-checkout",
		"post-merge",
		"reference-transaction",
	]) {
		const file = join(hooks, hook);
		writeFileSync(file, `#!/bin/sh\nprintf ran >> '${join(markers, "hook")}'\n`);
		chmodSync(file, 0o755);
	}
	git(repo, ["config", "core.fsmonitor", fsmonitor]);
	git(repo, ["config", "core.hooksPath", hooks]);
};

/** What plain git does in `repo`: a working tree comparison (fsmonitor) and a commit (hooks). The positive control. */
export const runPlainGit = (repo: string): void => {
	for (const args of [
		["status", "--porcelain"],
		["commit", "-q", "--allow-empty", "-m", "control"],
	]) {
		try {
			git(repo, args);
		} catch {
			// Only whether the armed program ran matters.
		}
	}
};

/** The marker files that exist under `markers`: which armed programs ran. */
export const ranIn = (markers: string): ReadonlyArray<string> =>
	existsSync(markers) ? readdirSync(markers).toSorted() : [];
