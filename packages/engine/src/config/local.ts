/**
 * Where a loaded config file came from, in load order (the order is also the
 * merge order: a later source overrides an earlier one).
 *
 * @public
 */
export interface ConfigSourceInfo {
	/** Absolute path of the file. */
	readonly path: string;
	/** `project` for a discovered or `--config` project file, `local` for its git-ignored overlay, `user` for XDG and native files, `system` for `/etc`. */
	readonly tier: "project" | "local" | "user" | "system";
}

/**
 * The git-ignored local overlay's path for a project config path: a trailing
 * `.toml` becomes `.local.toml` (`.okfit.toml` to `.okfit.local.toml`,
 * `.config/okfit.toml` to `.config/okfit.local.toml`, `custom.toml` to
 * `custom.local.toml`). A path with another ending gains `.local.toml`.
 *
 * @public
 */
export const localConfigPath = (projectConfigPath: string): string =>
	projectConfigPath.endsWith(".toml")
		? `${projectConfigPath.slice(0, -".toml".length)}.local.toml`
		: `${projectConfigPath}.local.toml`;

/** Maps a discovery resolver name to its tier (an unknown name counts as `user`). @internal */
export const tierOfResolver = (resolver: string): ConfigSourceInfo["tier"] =>
	resolver === "project" ? "project" : resolver === "system" ? "system" : "user";
