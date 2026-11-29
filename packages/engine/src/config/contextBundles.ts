import { YamlFrontmatter } from "@effected/markdown";
import type { Access } from "@okfit/core";
import { Bundle, readConfinedString } from "@okfit/core";
import type { FileSystem } from "effect";
import { Effect, Option, Path, Result } from "effect";
import { escapesRoot } from "../confinement.js";
import { withinRoot } from "../validate/repository.js";
import type { BundleSet, BundleState } from "./set.js";

/**
 * One declared bundle as `context` lists it.
 *
 * @public
 */
export interface ContextBundle {
	readonly name: string;
	/** Relative to the project root where the bundle is inside it, else absolute. */
	readonly path: string;
	readonly access: Access;
	readonly state: BundleState;
	readonly declaredIn: "project" | "local";
	/** The root `index.md` `description`, for a present bundle that has one. */
	readonly description?: string;
	/** The `purpose` of the checkout the bundle sits in, when it declares one. */
	readonly purpose?: string;
}

/** @public */
export interface ContextSetOptions {
	readonly set: BundleSet;
}

/** @public */
export interface ContextSetResult {
	/** Every declared bundle in declaration order: `not-mounted` and `invalid` ones included. */
	readonly bundles: ReadonlyArray<ContextBundle>;
}

/**
 * The `description` of a bundle's root `index.md`, or `undefined` when it has none, cannot be read confined, or its
 * frontmatter does not parse: orientation never fails on a bad index.
 */
const indexDescription = (root: string): Effect.Effect<string | undefined, never, FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const path = yield* Path.Path;
		if (yield* escapesRoot(root, "index.md")) return undefined;
		const text = yield* readConfinedString(root, path.join(root, "index.md")).pipe(
			Effect.catch(() => Effect.succeed(undefined)),
		);
		if (text === undefined) return undefined;
		const parsed = Bundle.parseDocument(text);
		if (!Result.isSuccess(parsed)) return undefined;
		const node = Option.getOrUndefined(parsed.success.frontmatter);
		if (node === undefined) return undefined;
		const read = yield* Effect.result(YamlFrontmatter.decode(node));
		if (!Result.isSuccess(read) || read.success === null || typeof read.success !== "object") return undefined;
		const description = (read.success as Record<string, unknown>).description;
		return typeof description === "string" && description !== "" ? description : undefined;
	});

/**
 * Lists every bundle the config declares, for orientation: its name, where it is, its access, state and where it was
 * declared, the description of its root `index.md` when it is present and has one, and the purpose of the checkout it
 * sits in. A bundle that is `not-mounted` or `invalid` is listed with no description and nothing else is read about it.
 * Like `runContext` this loads no bundle: it reads one file per present bundle, confined to its root.
 *
 * @public
 */
export const runContextSet = (
	options: ContextSetOptions,
): Effect.Effect<ContextSetResult, never, FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const path = yield* Path.Path;
		const bundles: Array<ContextBundle> = [];
		for (const entry of options.set.bundles) {
			const relative = path.relative(options.set.projectRoot, entry.root);
			const inside = withinRoot(options.set.projectRoot, entry.root, path);
			const description = entry.state === "present" ? yield* indexDescription(entry.root) : undefined;
			bundles.push({
				name: entry.name,
				path: inside ? (relative === "" ? "." : relative.split(path.sep).join("/")) : entry.root,
				access: entry.access,
				state: entry.state,
				declaredIn: entry.declaredIn,
				...(description === undefined ? {} : { description }),
				...(Option.isSome(entry.purpose) ? { purpose: entry.purpose.value } : {}),
			});
		}
		return { bundles };
	});
