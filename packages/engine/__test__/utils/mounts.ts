import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Git } from "@effected/git";
import { GitFixture } from "@effected/git/testing";
import type { MountSpec } from "@okfit/engine";
import { MountPlumbing } from "@okfit/engine";
import { Effect, FileSystem, Layer, Option, Path } from "effect";
import { gitOut, makeRemote } from "./remotes.js";

/** The plumbing over the real `Git` under the kit fixture's environment, with the platform beside it. */
export const GitLive = Layer.mergeAll(Git.layer, GitFixture.layer).pipe(Layer.provideMerge(NodeServices.layer));
export const PlumbingLive = MountPlumbing.layer.pipe(Layer.provideMerge(GitLive));

/** The same plumbing over a `Git` that records every `sparseCheckoutSet` call into `calls`. */
export const recordingPlumbing = (calls: Array<ReadonlyArray<string>>) => {
	const recording = Layer.effect(
		Git,
		Effect.gen(function* () {
			const real = yield* Git;
			return {
				...real,
				sparseCheckoutSet: (...args: Parameters<typeof real.sparseCheckoutSet>) =>
					Effect.suspend(() => {
						calls.push(args[1]);
						return real.sparseCheckoutSet(...args);
					}),
			};
		}),
	).pipe(Layer.provide(Git.layer));
	return MountPlumbing.layer.pipe(
		Layer.provide(recording),
		Layer.provideMerge(Layer.mergeAll(GitFixture.layer, NodeServices.layer)),
	);
};

export const REMOTE_FILES = {
	"a/f.md": "a\n",
	"b/f.md": "b\n",
	"c/f.md": "c\n",
	"root.md": "root\n",
};

/** A temp directory (real path), a seeded remote, and a superproject repository with one empty commit. */
export const makeWorld = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const dir = yield* fs
		.makeTempDirectoryScoped({ prefix: "okfit-mounts-" })
		.pipe(Effect.flatMap((made) => fs.realPath(made)));
	const remote = yield* makeRemote(dir, REMOTE_FILES);
	const superRoot = path.join(dir, "super");
	yield* fs.makeDirectory(superRoot);
	gitOut(superRoot, ["init", "-q", "-b", "main"]);
	gitOut(superRoot, ["commit", "-q", "--allow-empty", "-m", "init"]);
	return { dir, remote, superRoot };
});

export type World = Effect.Success<typeof makeWorld>;

export const submoduleSpec = (w: World, over: Partial<MountSpec> = {}): MountSpec => ({
	name: "docs",
	url: w.remote.url,
	path: join(w.superRoot, "vendor", "docs"),
	kind: "submodule",
	superproject: w.superRoot,
	sparse: Option.none(),
	branch: Option.none(),
	...over,
});

export const cloneSpec = (w: World, over: Partial<MountSpec> = {}): MountSpec => ({
	name: "docs",
	url: w.remote.url,
	path: join(w.superRoot, "vendor", "docs"),
	kind: "clone",
	superproject: w.superRoot,
	sparse: Option.none(),
	branch: Option.none(),
	...over,
});

/** Every file under `dir` (but `.git`) with its bytes, as base64. */
export const treeBytes = (dir: string, base = dir): Record<string, string> => {
	const out: Record<string, string> = {};
	for (const name of readdirSync(dir).sort()) {
		if (name === ".git") continue;
		const full = join(dir, name);
		const stat = lstatSync(full);
		const key = full.slice(base.length + 1);
		if (stat.isDirectory()) Object.assign(out, treeBytes(full, base));
		else out[key] = readFileSync(full).toString("base64");
	}
	return out;
};

/** The working tree, HEAD and status of a checkout: what a skip must leave exactly as it was. */
export const fingerprint = (dir: string) => ({
	tree: treeBytes(dir),
	head: gitOut(dir, ["rev-parse", "HEAD"]),
	status: gitOut(dir, ["status", "--porcelain"]),
});
