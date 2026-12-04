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
		const scratch = mkdtempSync(join(tmpdir(), "okfit-mcp-gitenv-"));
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
export const git = (cwd: string, args: ReadonlyArray<string>, input?: string): string =>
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
		...(input === undefined ? {} : { input }),
	})
		.toString()
		.trim();

/** The three kinds of program a checkout's own git config can make git run, by the marker each writes. */
export type Armed = "fsmonitor" | "hook" | "gpg";

/**
 * Makes `repo` a git repository holding what it already contains in one commit (carrying a `gpgsig` header, so `git
 * log` has a signature to verify), then arms its own config with the programs `which` names: `core.fsmonitor`,
 * `core.hooksPath` (every common hook) and `gpg.program` with `log.showSignature`. Each program appends to a file under `markers`, a directory outside the
 * repository. The arming comes last, so the setup's own git calls never run a program; `markers` is empty when this
 * returns. {@link ranIn} reads it back.
 */
export const armCheckout = (repo: string, markers: string, which: ReadonlyArray<Armed>): void => {
	mkdirSync(markers, { recursive: true });
	git(repo, ["-c", "init.defaultBranch=main", "init", "-q"]);
	git(repo, ["add", "-A"]);
	git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "seed"]);
	// Replace HEAD with a copy that carries a (forged) signature, so `git log --show-signature` runs the gpg program.
	const raw = git(repo, ["cat-file", "commit", "HEAD"]);
	const split = raw.indexOf("\n\n");
	const signature = "gpgsig -----BEGIN PGP SIGNATURE-----\n \n forged\n -----END PGP SIGNATURE-----";
	const forged = `${raw.slice(0, split)}\n${signature}${raw.slice(split)}`;
	git(repo, ["update-ref", "HEAD", git(repo, ["hash-object", "-t", "commit", "-w", "--stdin"], `${forged}\n`)]);

	const script = (name: string, body: string): string => {
		const file = join(markers, `..`, `${name}.sh`);
		writeFileSync(file, `#!/bin/sh\nprintf ran >> '${join(markers, name)}'\n${body}`);
		chmodSync(file, 0o755);
		return file;
	};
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
	if (which.includes("fsmonitor")) git(repo, ["config", "core.fsmonitor", script("fsmonitor", "")]);
	if (which.includes("hook")) git(repo, ["config", "core.hooksPath", hooks]);
	if (which.includes("gpg")) {
		git(repo, ["config", "gpg.program", script("gpg", "exit 1\n")]);
		git(repo, ["config", "log.showSignature", "true"]);
	}
};

/**
 * What plain git does in `repo`, one call per armed program: a working tree comparison (fsmonitor), a commit (hooks)
 * and a log of the signed commit (the gpg program). The positive control of a test that expects none of them to run.
 */
export const runPlainGit = (repo: string): void => {
	const ignore = (args: ReadonlyArray<string>) => {
		try {
			git(repo, args);
		} catch {
			// The program may fail (the gpg stand-in exits 1); only whether it ran matters.
		}
	};
	ignore(["status", "--porcelain"]);
	ignore(["diff", "--stat"]);
	ignore(["log", "-1", "--show-signature"]);
	ignore(["commit", "-q", "--allow-empty", "-m", "control"]);
};

/** The marker files that exist under `markers`: which armed programs ran. */
export const ranIn = (markers: string): ReadonlyArray<string> =>
	existsSync(markers) ? readdirSync(markers).toSorted() : [];
