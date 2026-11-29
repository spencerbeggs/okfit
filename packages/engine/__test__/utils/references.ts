import type { LoadedBundle } from "@okfit/core";
import { Effect, FileSystem, Layer, Option } from "effect";
import type { ReferenceRoot } from "../../src/config/set.js";
import type { ReferenceContext } from "../../src/validate/references.js";
import { TestPlatform } from "./platform.js";

/** A reference root named `name`, local at `local` or absent when `local` is undefined. */
export const rootOf = (
	name: string,
	local: string | undefined,
	repo = "o/n",
	path = "",
	missing = false,
): ReferenceRoot => ({
	name,
	repo,
	path,
	local: local === undefined ? Option.none() : Option.some(local),
	missing,
});

/** A context declaring `roots`, with `loaded` bundles by their root. */
export const contextOf = (
	roots: ReadonlyArray<ReferenceRoot>,
	options: {
		readonly loaded?: ReadonlyArray<{ readonly name: string; readonly bundle: LoadedBundle }>;
		readonly localOnly?: ReadonlyArray<string>;
		readonly declaredIn?: "project" | "local";
	} = {},
): ReferenceContext => ({
	references: new Map(roots.map((root) => [root.name, root])),
	loaded: new Map((options.loaded ?? []).map((entry) => [entry.bundle.root, entry])),
	localOnly: new Set(options.localOnly ?? []),
	declaredIn: options.declaredIn ?? "project",
});

/**
 * The live test platform with its `FileSystem` replaced by one that appends `<method> <path>` to `calls` before
 * delegating, for the methods that read the disk: a test asserts that no call names a path that must never be touched.
 */
export const recordingPlatform = (calls: Array<string>) =>
	Layer.merge(
		TestPlatform,
		Layer.effect(
			FileSystem.FileSystem,
			Effect.gen(function* () {
				const base = yield* FileSystem.FileSystem;
				const noted =
					<A, B>(method: string, call: (path: string) => Effect.Effect<A, B>) =>
					(path: string) =>
						Effect.suspend(() => {
							calls.push(`${method} ${path}`);
							return call(path);
						});
				return {
					...base,
					exists: noted("exists", (p) => base.exists(p)),
					stat: noted("stat", (p) => base.stat(p)),
					lstat: noted("lstat", (p) => base.lstat(p)),
					realPath: noted("realPath", (p) => base.realPath(p)),
					readFile: noted("readFile", (p) => base.readFile(p)),
					readFileString: (p: string, encoding?: string) =>
						Effect.suspend(() => {
							calls.push(`readFileString ${p}`);
							return base.readFileString(p, encoding);
						}),
					readDirectory: (p: string, options?: { readonly recursive?: boolean }) =>
						Effect.suspend(() => {
							calls.push(`readDirectory ${p}`);
							return base.readDirectory(p, options);
						}),
					readLink: noted("readLink", (p) => base.readLink(p)),
					open: (p: string, options?: { readonly flag?: FileSystem.OpenFlag; readonly mode?: number }) =>
						Effect.suspend(() => {
							calls.push(`open ${p}`);
							return base.open(p, options);
						}),
				} as FileSystem.FileSystem;
			}),
		).pipe(Layer.provide(TestPlatform)),
	);
