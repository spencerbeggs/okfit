import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Git } from "@effected/git";
import { Effect, Layer, Option } from "effect";
import { buildConfigLayer } from "../../src/config/layer.js";
import type { ResolvedProjectConfig } from "../../src/config/resolve.js";
import { resolveProjectConfig } from "../../src/config/resolve.js";
import type { BundleSet } from "../../src/config/set.js";
import { resolveBundleSet } from "../../src/config/set.js";
import type { BundleRun } from "../../src/validate/runSet.js";
import { testEnv } from "./configEnv.js";
import { TestPlatform } from "./platform.js";

/** Writes `files` (relative path to text) under `dir`, creating parents. Reads as a typed Effect. */
export const writeTree = (dir: string, files: Readonly<Record<string, string>>): Effect.Effect<void> =>
	Effect.promise(async () => {
		for (const [rel, text] of Object.entries(files)) {
			await mkdir(dirname(join(dir, rel)), { recursive: true });
			await writeFile(join(dir, rel), text, "utf8");
		}
	});

/** Creates the directories `rels` under `dir`. */
export const makeDirs = (dir: string, rels: ReadonlyArray<string>): Effect.Effect<void> =>
	Effect.promise(async () => {
		for (const rel of rels) await mkdir(join(dir, rel), { recursive: true });
	});

/** `resolveProjectConfig` for the project at `projectRoot` whose config is `okfit.toml` there, keeping its failure typed. */
export const tryResolvedAt = (projectRoot: string) => {
	const explicit = Option.some(join(projectRoot, "okfit.toml"));
	return resolveProjectConfig({
		pathArg: Option.some(projectRoot),
		explicitConfigPath: explicit,
		cwd: projectRoot,
	}).pipe(
		Effect.provide(buildConfigLayer({ explicitConfigPath: explicit, discoveryCwd: projectRoot })),
		Effect.provide(testEnv),
	);
};

/** {@link tryResolvedAt}, dying on failure (the local overlay beside the project file applies). */
export const resolvedAt = (projectRoot: string): Effect.Effect<ResolvedProjectConfig> =>
	Effect.orDie(tryResolvedAt(projectRoot));

/** A `Git` double whose `remoteUrl` answers `url` (or none). */
export const gitAnswering = (url: string | undefined): Layer.Layer<Git> =>
	Git.layerTest({ remoteUrl: () => Effect.succeed(url === undefined ? Option.none() : Option.some(url)) });

/** Resolves the bundle set of the project at `projectRoot`, over the live platform and the given `Git`. */
export const setAt = (projectRoot: string, git: Layer.Layer<Git> = gitAnswering(undefined)) =>
	Effect.gen(function* () {
		return yield* resolveBundleSet(yield* resolvedAt(projectRoot));
	}).pipe(Effect.provide(Layer.merge(TestPlatform, git)));

/** The bundle entry named `name`, failing the test when absent. */
export const entryNamed = (set: BundleSet, name: string) => {
	const found = set.bundles.find((b) => b.name === name);
	if (found === undefined)
		throw new Error(`no bundle named ${name}; have ${set.bundles.map((b) => b.name).join(", ")}`);
	return found;
};

/** The run of the bundle named `name`, failing the test when absent. */
export const getEntry = (runs: ReadonlyArray<BundleRun>, name: string): BundleRun => {
	const found = runs.find((r) => r.entry.name === name);
	if (found === undefined)
		throw new Error(`no run for bundle ${name}; have ${runs.map((r) => r.entry.name).join(", ")}`);
	return found;
};

/** The `RunResult` of the bundle named `name`, failing the test when it has none. */
export const resultOf = (runs: ReadonlyArray<BundleRun>, name: string) => {
	const result = getEntry(runs, name).result;
	if (Option.isNone(result)) throw new Error(`bundle ${name} has no result`);
	return result.value;
};
