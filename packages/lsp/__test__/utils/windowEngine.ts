import type { MemoryFileSystemGate } from "@effected/memfs";
import { MemoryFileSystem } from "@effected/memfs";
import { DateTime, Layer } from "effect";
import type { SessionRegistryServices } from "../../src/session/registry.js";
import type { RootOutcome } from "../../src/session/window.js";
import { testPlatformOutsideRepository } from "./platform.js";

/** The clock the window engine tests read: pinned, so no lint depends on the wall clock. */
export const NOW = DateTime.makeUnsafe("2026-12-07T00:00:00Z");

/**
 * {@link testPlatformOutsideRepository} where a read the `gate` holds stops at it until the gate is released: a test
 * holds a config read in flight, with the engine part-way through resolving a folder. Build the gate with
 * `MemoryFileSystem.gate({ path, times: 1 })`, so only the first read of that file is held; gating `readFile` holds
 * `readFileString` too.
 */
export const platformWithHeldRead = (gate: MemoryFileSystemGate): Layer.Layer<SessionRegistryServices> =>
	Layer.provideMerge(MemoryFileSystem.layerFaulty({ readFile: gate }), testPlatformOutsideRepository());

/** The `Validated` outcome of a revalidate; any other outcome fails the test that asked for it. */
export const validatedOf = (outcome: RootOutcome): Extract<RootOutcome, { readonly _tag: "Validated" }> => {
	if (outcome._tag !== "Validated") throw new Error(`expected a Validated outcome, got ${outcome._tag}`);
	return outcome;
};
