import { lstat, readFile, readdir, readlink, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { makeSandbox, writeSeedInto } from "./fixtures.js";
import type { OkfitRun } from "./okfit.js";
import { runOkfit } from "./okfit.js";
import { TestPlatform } from "./platform.js";
import { commit, initRepo } from "./repo.js";
import { OWN_CONFIG, note } from "./set.js";

/** The text of the outside directory's concept: it must never appear in any output. */
export const LEAK = "SECRET-DESCRIPTION-DO-NOT-PRINT";

/** Every entry under `dir` with its kind and, for a file, its bytes (a link as its target): what "nothing changed" means. */
export const snapshot = async (dir: string): Promise<Record<string, string>> => {
	const out: Record<string, string> = {};
	const walk = async (current: string, prefix: string): Promise<void> => {
		for (const name of (await readdir(current)).sort()) {
			const full = join(current, name);
			const info = await lstat(full);
			const key = `${prefix}${name}`;
			if (info.isSymbolicLink()) out[key] = `link:${await readlink(full)}`;
			else if (info.isDirectory()) {
				out[`${key}/`] = "dir";
				await walk(full, `${key}/`);
			} else out[key] = `${info.size}:${await readFile(full, "utf8")}`;
		}
	};
	await walk(dir, "");
	return out;
};

/**
 * One boundary shape (boundary-rule.md): the project's config, the links to make (`[link, target]`, project-relative
 * link path), and where under the outside directory the bundle the links reach lives (`""` for the outside root).
 */
export interface EscapeShape {
	readonly config: string;
	readonly files?: Readonly<Record<string, string>>;
	readonly links: ReadonlyArray<readonly [string, string]>;
	readonly bundleAt?: string;
}

/**
 * Builds `shape` in a fresh sandbox: the project is a committed git repository, and the outside directory (beside the
 * project, `<root>/outside`) is a separate committed git repository holding a bundle whose concept carries {@link LEAK},
 * so a command that ran git or `sync` there would change its bytes.
 */
export const escapeScenario = (shape: EscapeShape) =>
	Effect.gen(function* () {
		const sandbox = yield* Effect.promise(() => makeSandbox("okfit-escape-"));
		const outside = join(dirname(sandbox.cwd), "outside");
		const bundle = shape.bundleAt === undefined || shape.bundleAt === "" ? outside : join(outside, shape.bundleAt);
		yield* Effect.promise(async () => {
			await writeSeedInto(sandbox.cwd, { "okfit.toml": shape.config, ...(shape.files ?? {}) });
			await writeSeedInto(bundle, {
				"okfit.toml": OWN_CONFIG,
				"index.md": "# Index\n",
				"leak.md": note(`description: ${LEAK}\n`),
			});
			await initRepo(outside, sandbox.env);
			await commit(outside, { message: "outside", authoredAt: "2026-09-01T00:00:00+00:00" }, sandbox.env);
			for (const [link, target] of shape.links) await symlink(target, join(sandbox.cwd, ...link.split("/")));
			await initRepo(sandbox.cwd, sandbox.env);
			await commit(sandbox.cwd, { message: "seed", authoredAt: "2026-09-02T00:00:00+00:00" }, sandbox.env);
		});
		return {
			sandbox,
			outside,
			run: (args: ReadonlyArray<string>): Effect.Effect<OkfitRun, unknown> =>
				runOkfit(args, sandbox).pipe(Effect.provide(TestPlatform)),
		};
	}).pipe(Effect.provide(TestPlatform));

/** The read and write commands a reviewer runs against a shape, each in text and JSON, the named bundle `name` included. */
export const battery = (name: string): ReadonlyArray<ReadonlyArray<string>> => [
	["query", "list"],
	["query", "list", "--format", "json"],
	["query", "list", "--bundle", name, "--format", "json"],
	["query", "get", "leak", "--bundle", name],
	["query", "get", "leak", "--bundle", name, "--format", "json"],
	["validate"],
	["validate", "--format", "json"],
	["graph"],
	["graph", "--format", "json"],
	["context"],
	["context", "--format", "json"],
	["context", "--trust"],
	["context", "--trust", "--format", "json"],
	["context", "--bundle", name, "--trust"],
	["stale"],
	["stale", "--format", "json"],
	["stale", "--bundle", name],
	["sync"],
	["sync", "--format", "json"],
	["sync", "--bundle", name],
	["sync", "--bundle", name, "--format", "json"],
];
