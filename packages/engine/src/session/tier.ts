import type { GitCommandError, UnknownRefError } from "@effected/git";
import type { BundleLoadError } from "@okfit/core";
import type { ConceptOutsideRepositoryError, GitHistoryError, RepositoryConfigRefusedError } from "@okfit/profiles";
import type { PlatformError } from "effect";

/**
 * `edit` skips the git tier of the provenance lint (`skipProvenance: true`); `full` runs every tier.
 *
 * @public
 */
export type RevalidateTier = "edit" | "full";

/**
 * Exactly `run`'s failure union.
 *
 * @public
 */
export type RevalidateError =
	| BundleLoadError
	| GitHistoryError
	| GitCommandError
	| UnknownRefError
	| ConceptOutsideRepositoryError
	| RepositoryConfigRefusedError
	| PlatformError.PlatformError;
