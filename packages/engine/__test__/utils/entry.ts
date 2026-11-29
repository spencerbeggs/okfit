import type { Access } from "@okfit/core";
import { OkfitConfig } from "@okfit/core";
import { Option } from "effect";
import type { BundleEntry } from "../../src/config/set.js";

/**
 * A `BundleEntry` for the bundle at `root`, for a test that only needs what the engine's writers read of one: its
 * access and where it came from. `over` replaces any field.
 */
export const entryOf = (root: string, access: Access, over: Partial<BundleEntry> = {}): BundleEntry => ({
	name: "kb",
	root,
	projectRoot: root,
	config: OkfitConfig.DEFAULTS,
	profile: Option.none(),
	profileName: "default",
	configPath: undefined,
	access,
	state: "present",
	declaredIn: "project",
	checkout: Option.none(),
	purpose: Option.none(),
	references: new Map(),
	issues: [],
	...over,
});
