import { Git } from "@effected/git";
import type { Effect } from "effect";

/**
 * The run options for git okfit runs in the consumer's OWN repository, read-only: `@effected/git`'s untrusted mode in
 * its pin form (`repositoryConfig: "pin"`), discovery read once per wrapped scope. Every program the repository's
 * config could start (fsmonitor, hooks, filters, drivers, aliases, signing and credential programs) is pinned off,
 * but its other keys are left alone, so an ordinary repository (a commit template, an editor extension's branch notes,
 * a tool's own section) is read rather than refused. The mode still refuses what no pin reaches: an `include.*` or
 * `includeIf.*` directive and `core.sshCommand`, as a `GitCommandError` with `kind: "refused"`,
 * `reason: "repository-config"` and the key names in `keys`.
 *
 * A read wrapped in {@link inDeclaredCheckout} as well keeps the strict allow-list: the kit relaxes the first layer
 * only while every scope that turns the mode on asks for `"pin"`.
 *
 * @public
 */
export const inConsumerRepository: <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> =
	Git.withRunOptions({
		untrusted: { reuse: "scope", repositoryConfig: "pin" },
	});

/**
 * The run options for git okfit runs inside a declared checkout (another repository's content): `@effected/git`'s
 * untrusted mode with its default `repositoryConfig: "refuse"`, which holds the checkout's own config to the kit's
 * allow-list. Wrapped around a read that uses {@link inConsumerRepository}, it restores the allow-list for that read.
 *
 * @public
 */
export const inDeclaredCheckout: <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = Git.withRunOptions(
	{
		untrusted: { reuse: "scope" },
	},
);
