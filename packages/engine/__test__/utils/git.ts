import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitRecorder } from "@effected/git/testing";
import { GitFixture } from "@effected/git/testing";
import { Effect } from "effect";

/** A git environment that ignores the host's global and system config: the kit's fixture environment over `process.env`, which also drops a hook's `GIT_DIR`. */
const GIT_ENV = GitFixture.envOver(process.env, { strict: true });

/** Runs git in `cwd`, with both commit dates pinned to `date` when given. */
export const git = (cwd: string, args: ReadonlyArray<string>, date?: string): void => {
	execFileSync("git", [...args], {
		cwd,
		env: date === undefined ? GIT_ENV : { ...GIT_ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
		stdio: "pipe",
	});
};

/** A real (symlink-resolved) temp directory, removed afterwards. */
export const withDir = <A, E, R>(prefix: string, body: (dir: string) => Effect.Effect<A, E, R>) =>
	Effect.acquireUseRelease(
		Effect.promise(async () => realpath(await mkdtemp(join(tmpdir(), prefix)))),
		body,
		(dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
	);

/** `git init` with a fixed identity and no signing. */
export const initRepo = (dir: string): void => {
	git(dir, ["-c", "init.defaultBranch=main", "init", "-q"]);
	git(dir, ["config", "user.name", "Ada"]);
	git(dir, ["config", "user.email", "ada@example.com"]);
	git(dir, ["config", "commit.gpgsign", "false"]);
};

/** Stages everything and commits it at `date`. */
export const commit = (dir: string, message: string, date: string): void => {
	git(dir, ["add", "-A"]);
	git(dir, ["commit", "-q", "-m", message], date);
};

/**
 * Replaces `HEAD` with a copy of itself that carries a `gpgsig` header, so `git log` has a signature to verify (the
 * `%G?` placeholder runs the configured gpg program). The signature is not valid: it only has to look signed.
 */
export const forgeSignature = (dir: string): void => {
	const run = (args: ReadonlyArray<string>, input?: string): string =>
		execFileSync("git", [...args], { cwd: dir, env: GIT_ENV, ...(input === undefined ? {} : { input }) })
			.toString()
			.trim();
	const raw = execFileSync("git", ["cat-file", "commit", "HEAD"], { cwd: dir, env: GIT_ENV }).toString();
	const split = raw.indexOf("\n\n");
	const signature = "gpgsig -----BEGIN PGP SIGNATURE-----\n \n forged\n -----END PGP SIGNATURE-----";
	const forged = `${raw.slice(0, split)}\n${signature}${raw.slice(split)}`;
	run(["update-ref", "HEAD", run(["hash-object", "-t", "commit", "-w", "--stdin"], forged)]);
};

/** The pathspec of each `lsFiles` call a recorder saw, oldest first; a call that named none gives `[]`. */
export const lsFilesPathspecs = (recorder: GitRecorder): ReadonlyArray<ReadonlyArray<string>> =>
	recorder
		.callsTo("lsFiles")
		.map(([, options]) =>
			typeof options === "object" && options !== null && "pathspec" in options && Array.isArray(options.pathspec)
				? options.pathspec.filter((entry): entry is string => typeof entry === "string")
				: [],
		);
