import { Flag } from "effect/cli";

/**
 * `--bundle <name>`: run the command on one bundle of the project's bundle set instead of every present one. An
 * unknown name is a refused request (exit 64) that lists the declared bundles.
 *
 * @public
 */
export const bundleFlag = Flag.String("bundle").pipe(
	Flag.optional,
	Flag.withDescription("run on this bundle of the project's bundle set only (default: every present bundle)"),
);

/**
 * `--no-local`: ignore `okfit.local.toml`, the git-ignored file that adds this machine's own bundles and checkouts,
 * so the result is what CI sees.
 *
 * @public
 */
export const noLocalFlag = Flag.Boolean("no-local").pipe(
	Flag.withDefault(false),
	Flag.withDescription("ignore okfit.local.toml (the git-ignored local config) for this run"),
);

/**
 * `--verbose`: also print every config file that was loaded, with its tier, on stderr.
 *
 * @public
 */
export const verboseFlag = Flag.Boolean("verbose").pipe(
	Flag.withDefault(false),
	Flag.withDescription("print each config file that was loaded, with its tier, on stderr"),
);
