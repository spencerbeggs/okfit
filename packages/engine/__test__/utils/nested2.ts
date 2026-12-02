import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MountPlumbing } from "@okfit/engine";
import { Effect, FileSystem, Option } from "effect";
import { writeMarkerScript } from "./mounts.js";
import { networkUrl } from "./network.js";
import { gitOut, makeRemote } from "./remotes.js";

/**
 * A consumer clone with a RELATIVE `.gitmodules` url and two nested repositories, both armed with a program that writes a
 * marker OUTSIDE them: `a`, a clean initialised submodule (hooks armed in its module git directory), and `b`, a hand clone
 * at a registered but uninitialised path (hooks and `core.fsmonitor` armed). Plain `git status` in the consumer descends into
 * both and fires them (the control); okfit must run no command in the consumer that does.
 */
export const twoNested = Effect.gen(function* () {
	const plumbing = yield* MountPlumbing;
	const fs = yield* FileSystem.FileSystem;
	const dir = yield* fs
		.makeTempDirectoryScoped({ prefix: "okfit-nested2-" })
		.pipe(Effect.flatMap((made) => fs.realPath(made)));
	const rel = join(dir, "rel");
	mkdirSync(rel);
	const subA = yield* makeRemote(rel, { "a/f.md": "a\n", "root.md": "r\n" }, { name: "suba" });
	const subB = yield* makeRemote(rel, { "b/f.md": "b\n", "root.md": "r\n" }, { name: "subb" });
	const sup = yield* makeRemote(rel, { "readme.md": "super\n" }, { name: "super" });
	const work = join(dir, "work");
	gitOut(dir, ["clone", "-q", networkUrl(sup.url), work]);
	gitOut(work, ["submodule", "add", "-q", "../suba.git", "vendor/a"]);
	gitOut(work, ["submodule", "add", "-q", "../subb.git", "vendor/b"]);
	gitOut(work, ["commit", "-q", "-m", "add a and b"]);
	gitOut(work, ["push", "-q", "origin", "main"]);
	const consumer = join(dir, "consumer");
	gitOut(dir, ["clone", "-q", networkUrl(sup.url), consumer]);
	const specA = {
		name: "vendor/a",
		url: networkUrl(subA.url),
		path: join(consumer, "vendor", "a"),
		kind: "submodule" as const,
		superproject: consumer,
		sparse: Option.none(),
		branch: Option.none(),
	};
	const specB = { ...specA, name: "vendor/b", url: networkUrl(subB.url), path: join(consumer, "vendor", "b") };
	yield* plumbing.mount(specA);
	gitOut(consumer, ["clone", "-q", specB.url, specB.path]);
	const marks = { a: join(dir, "a.marker"), b: join(dir, "b.marker"), bfs: join(dir, "bfs.marker") };
	const aHooks = join(gitOut(specA.path, ["rev-parse", "--absolute-git-dir"]), "hooks");
	mkdirSync(aHooks, { recursive: true });
	writeMarkerScript(join(aHooks, "post-index-change"), marks.a);
	mkdirSync(join(specB.path, ".git", "hooks"), { recursive: true });
	writeMarkerScript(join(specB.path, ".git", "hooks", "post-index-change"), marks.b);
	gitOut(specB.path, ["config", "core.fsmonitor", writeMarkerScript(join(dir, "bfs.sh"), marks.bfs)]);
	// Touch a tracked file's stat data so a status in each repository has an index to refresh.
	writeFileSync(join(specA.path, "root.md"), "r\n");
	writeFileSync(join(specB.path, "root.md"), "r\n");
	const fired = () =>
		Object.entries(marks)
			.filter(([, file]) => existsSync(file))
			.map(([name]) => name);
	const clear = () => {
		for (const file of Object.values(marks)) rmSync(file, { force: true });
	};
	return { plumbing, dir, consumer, specA, specB, marks, fired, clear, sup, subA, subB };
});
