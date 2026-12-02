import { fileURLToPath } from "node:url";
import { Git } from "@effected/git";
import { GitFixture } from "@effected/git/testing";

/**
 * A user-scope git config that rewrites `https://example.invalid/<absolute path>` to `file:///<absolute path>`. The
 * kit's untrusted mode refuses a checkout whose own `remote.<n>.url` is local, so a fixture checkout is wired to the
 * network-looking address and git reaches the local bare repository through this rewrite, which is the user's own
 * (global) config and never held to the checkout allow-list. The fixture's `GIT_ALLOW_PROTOCOL=file` admits the
 * rewritten transport.
 */
export const REWRITE_CONFIG = fileURLToPath(new URL("../fixtures/git/network-rewrite.gitconfig", import.meta.url));

/** The network-looking address of a local repository (a path or a `file://` URL) that {@link REWRITE_CONFIG} maps back. */
export const networkUrl = (local: string): string => {
	const path = local.startsWith("file://") ? fileURLToPath(local) : local;
	return `https://example.invalid${path}`;
};

/** The fixture's run options with {@link REWRITE_CONFIG} as the user scope, widened to `allowProtocol` when given. */
export const rewriteRunOptions = (allowProtocol?: ReadonlyArray<string> | "any") =>
	GitFixture.runOptionsWith({
		globalConfig: REWRITE_CONFIG,
		...(allowProtocol === undefined ? {} : { allowProtocol }),
	});

/** `GitFixture.layer` with {@link REWRITE_CONFIG} as the user scope: compose it beside `Git.layer`. */
export const GitFixtureRewrite = Git.layerRunOptions(rewriteRunOptions());
