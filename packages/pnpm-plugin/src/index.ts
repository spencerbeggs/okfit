/**
 * The catalogs `@okfit/pnpm-plugin-okfit` serves, for programmatic reads. The
 * package's real job is its `pnpmfile.mjs`, which pnpm loads as a config
 * dependency.
 *
 * @packageDocumentation
 */

import { catalogs as declared } from "rolldown-pnpm-config/virtual/catalogs";

/**
 * The catalogs a consumer installs, as the plugin's `updateConfig` hook
 * presents them to pnpm: `okfit` (every publishable `@okfit/*` package) and its
 * `okfit:peers` twin, whose ranges are floored to their minor for use in
 * `peerDependencies`.
 *
 * @public
 */
export const catalogs: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
	["okfit", new Map(declared.get("okfit") ?? [])],
	["okfit:peers", new Map(declared.get("okfit:peers") ?? [])],
]);
