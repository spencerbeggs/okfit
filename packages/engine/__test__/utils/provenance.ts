import { Git } from "@effected/git";
import { GitHistory } from "@okfit/profiles";
import { DateTime, Effect, Layer, Option } from "effect";

/** The instant the scripted history's one commit was made: no concept stamped with another instant matches it. */
export const COMMITTED_AT = "2026-06-01T08:00:00Z";

/** A concept stamped at an instant that is not {@link COMMITTED_AT}, with no recorded digest: tier 2 reports it. */
export const unmigratedConcept = (title: string, at = "2020-01-01T00:00:00Z"): string =>
	`---\ntype: Module\ntitle: ${title}\ngenerated:\n  by: human:okfit-test\n  at: ${at}\n---\n\n# ${title}\n\nBody.\n`;

/** A concept whose recorded body digest is not its body's: tier 1 reports it, with no git call. */
export const digestDriftedConcept = (title: string): string =>
	`---\ntype: Module\ntitle: ${title}\ngenerated:\n  by: human:okfit-test\n  at: ${COMMITTED_AT}\nx-okfit-integrity:\n  generated:\n    body: 0123456789abcdef\n---\n\n# ${title}\n\nBody.\n`;

/** How often the scripted git history was asked for a path's log. */
export interface HistoryCalls {
	count: number;
}

/**
 * `Git` and `GitHistory` doubles over a committed tree: the repository is `/repo`, HEAD holds the text `seed` holds
 * at each path, and every path has one commit at {@link COMMITTED_AT}. `calls.count` counts the history reads.
 */
export const committedTree = (
	seed: Readonly<Record<string, string>>,
	calls: HistoryCalls,
): { readonly git: Layer.Layer<Git>; readonly history: Layer.Layer<GitHistory> } => ({
	git: Git.layerTest({
		repoRoot: () => Effect.succeed("/repo"),
		show: (_cwd: string, _ref: string, file: string) => Effect.succeed(Option.fromNullishOr(seed[`/repo/${file}`])),
	}),
	history: Layer.succeed(GitHistory, {
		pathLog: (_root: string, file: string) =>
			Effect.sync(() => {
				calls.count += 1;
				return [
					{
						sha: "0123456789abcdef0123456789abcdef01234567",
						path: file,
						authoredAt: DateTime.makeUnsafe(COMMITTED_AT),
						committedAt: DateTime.makeUnsafe(COMMITTED_AT),
						authorName: "Author",
						authorEmail: "author@example.com",
					},
				];
			}),
	} as unknown as GitHistory["Service"]),
});
