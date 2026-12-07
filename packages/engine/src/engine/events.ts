import type { Diagnostic, LoadedBundle, OkfitConfig } from "@okfit/core";
import type { Profile } from "@okfit/profiles";
import type { DateTime, Option } from "effect";
import type { ResolveProjectConfigInput } from "../config/resolve.js";
import type { Recomputed } from "../facts/FactGraph.js";
import type { RenderedDiagnostic } from "../render/sort.js";
import type { DiagnosticsByFile } from "../session/diff.js";
import type { RevalidateError, RevalidateTier } from "../session/tier.js";
import type { ReferenceContext } from "../validate/references.js";

/**
 * One bundle's fixed inputs. `BundleSessionOptions` is assignable to it.
 *
 * @internal
 */
export interface BundleInputs {
	readonly root: string;
	/** Absolute project root: the only place a repository `resource` is ever checked. */
	readonly projectRoot: string;
	readonly config: OkfitConfig;
	readonly profile: Option.Option<Profile>;
	/** The config file the project resolved, named in messages about it; omit when none was found. */
	readonly configPath?: string | undefined;
	/** The OKF version whose migration report the bundle adds, only while it reads as older; omit for none. */
	readonly migrationTarget?: string | undefined;
	/** The declared checkout the bundle sits in; `None` reads its repository as the consumer's own. Omit for strict reads. */
	readonly checkout?: Option.Option<string> | undefined;
}

/**
 * One project folder to resolve: what `resolveProjectConfig` and `provideConfig` take today.
 *
 * @internal
 */
export interface FolderInput {
	/** The engine's key for the folder: an absolute path. */
	readonly folder: string;
	readonly resolve: ResolveProjectConfigInput;
	/** `provideConfig`'s `discoveryCwd`. */
	readonly discoveryCwd: string;
}

/**
 * One thing that changed. The config and folder changes are accepted and do nothing yet.
 *
 * @internal
 */
export type EngineChange =
	| { readonly _tag: "DocumentOpened"; readonly path: string; readonly text: string; readonly version?: number }
	| { readonly _tag: "DocumentChanged"; readonly path: string; readonly text: string; readonly version?: number }
	| { readonly _tag: "DocumentClosed"; readonly path: string }
	| { readonly _tag: "BundlePinned"; readonly inputs: BundleInputs }
	| { readonly _tag: "BundleUnpinned"; readonly root: string }
	| { readonly _tag: "ConfigChanged"; readonly path: string }
	| { readonly _tag: "ConfigRemoved"; readonly path: string }
	| { readonly _tag: "FolderAdded"; readonly folder: FolderInput }
	| { readonly _tag: "FolderRemoved"; readonly folder: string };

/**
 * What a caller hands the engine: the changes to commit, then which bundles to validate.
 *
 * @internal
 */
export interface EngineEvent {
	readonly changes: ReadonlyArray<EngineChange>;
	/** Read once by the caller; the engine never reads a clock. */
	readonly now: DateTime.Utc;
	readonly tier: RevalidateTier;
	/**
	 * Which bundles to validate after the commit. `"touched"` (the default): the bundle that owns each changed
	 * document. `"none"`: commit only. Roots: exactly those that are pinned.
	 */
	readonly validate?: "touched" | "none" | ReadonlyArray<string>;
	/** Reference contexts for pinned bundles, keyed by root; keys are resolved, and when two resolve to one root the last wins. */
	readonly references?: ReadonlyMap<string, ReferenceContext>;
	/** `validate --target`: adds `RunResult.migration`. */
	readonly target?: string;
}

/**
 * What validating one bundle came to.
 *
 * @internal
 */
export type BundleOutcome =
	| {
			readonly _tag: "Validated";
			/** Only the files whose diagnostics differ from the last validation, keyed by bundle-relative posix path. */
			readonly changed: ReadonlyMap<string, ReadonlyArray<RenderedDiagnostic>>;
			/** Every file's current diagnostics. */
			readonly current: DiagnosticsByFile;
			readonly bundle: LoadedBundle;
	  }
	| { readonly _tag: "Failed"; readonly error: RevalidateError }
	| { readonly _tag: "Refused"; readonly finding: Diagnostic };

/**
 * What one event came to.
 *
 * @internal
 */
export interface EventOutcome {
	/** 1 for the first event whose changes the engine applied, then 2, 3, ... in the order applied. */
	readonly sequence: number;
	/** One entry per bundle validated in this event, keyed by root. */
	readonly bundles: ReadonlyMap<string, BundleOutcome>;
	/** Config paths this event accepted, rejected, and decoded. */
	readonly accepted: ReadonlyArray<string>;
	readonly rejected: ReadonlyArray<string>;
	readonly decoded: ReadonlyArray<string>;
	/** Every fact the event's commits recomputed, in order. */
	readonly recomputed: ReadonlyArray<Recomputed>;
}
