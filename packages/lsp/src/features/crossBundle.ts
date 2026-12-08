/**
 * Where a named reference (`<name>:<path>`) under the cursor lands, for hover and definition.
 *
 * @packageDocumentation
 */

import type { ConceptId, LoadedBundle, LoadedConcept, OkfitConfig } from "@okfit/core";
import { resolveReference } from "@okfit/engine";
import type { FileSystem, Path } from "effect";
import { Effect, Option } from "effect";
import type { SessionHandle, SessionRegistryShape } from "../session/registry.js";
import { referenceAt } from "./locate.js";

/** What a reference resolves to. */
export type ReferenceTarget =
	| {
			readonly _tag: "concept";
			/** The bundle's name in the set. */
			readonly bundleName: string;
			/** The target bundle as last loaded. */
			readonly bundle: LoadedBundle;
			readonly concept: LoadedConcept;
			/** The target's live session, when it has one (its trust signals are then known). */
			readonly live: Option.Option<SessionHandle>;
			/** Whether the target is the project's own bundle (everything else is another repository's text). */
			readonly own: boolean;
	  }
	| { readonly _tag: "file"; readonly absolute: string };

/**
 * The reference at `offset` of the concept at `conceptPath` in `handle`'s bundle, resolved against the bundles of its
 * set as each was last loaded (`registry.referenceContext`). `None` when no reference is at `offset`, the bundle declares
 * none, or it lands on nothing the editor can open (an unmounted bundle, a missing file or an undeclared name).
 */
export const referenceTargetAt = (
	registry: SessionRegistryShape,
	handle: SessionHandle,
	bundle: LoadedBundle,
	config: OkfitConfig,
	conceptPath: string,
	offset: number,
): Effect.Effect<Option.Option<ReferenceTarget>, never, FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const written = referenceAt(bundle, config, conceptPath, offset);
		if (Option.isNone(written)) return Option.none();
		const context = yield* registry.referenceContext(handle);
		if (Option.isNone(context)) return Option.none();
		const resolved = yield* Effect.option(resolveReference(context.value, written.value.value));
		if (Option.isNone(resolved)) return Option.none();
		const resolution = resolved.value;
		if (resolution._tag === "file") return Option.some({ _tag: "file", absolute: resolution.absolute } as const);
		if (resolution._tag !== "concept") return Option.none();
		const live = yield* registry.sessionAt(resolution.absolute);
		const liveBundle = Option.isSome(live) ? yield* live.value.session.bundle() : Option.none();
		const loaded = Option.isSome(liveBundle)
			? liveBundle.value
			: [...context.value.loaded.values()].find((entry) => entry.name === resolution.bundle)?.bundle;
		const concept = loaded?.concepts.get(resolution.id as ConceptId);
		if (loaded === undefined || concept === undefined) return Option.none();
		const own = Option.isSome(live) ? live.value.own : handle.own && handle.name === resolution.bundle;
		return Option.some({
			_tag: "concept",
			bundleName: resolution.bundle,
			bundle: loaded,
			concept,
			live,
			own,
		} as const);
	});
