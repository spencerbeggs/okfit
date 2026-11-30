import { Git } from "@effected/git";
import { Effect } from "effect";

/**
 * The project's unstaged paths, with git told to ignore submodules.
 *
 * @remarks
 * A plain `git diff --name-only` in the project walks every gitlink and asks the nested repository about itself, which
 * runs THAT repository's programs (its `core.fsmonitor`, a `post-index-change` hook), a mounted checkout's included.
 * `diff.ignoreSubmodules=all` stops it. `sync` wants the project's own changed files only, and a gitlink path is never one
 * of them, so its answer is the same.
 *
 * @internal
 */
export const unstagedPaths = (root: string) =>
	Effect.gen(function* () {
		const git = yield* Git;
		return yield* git.unstagedChanges(root);
	}).pipe(Git.withRunOptions({ config: { "diff.ignoreSubmodules": "all" } }));
