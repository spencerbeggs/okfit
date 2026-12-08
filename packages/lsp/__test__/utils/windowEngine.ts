import { DateTime, Deferred, Effect, FileSystem, Layer } from "effect";
import type { SessionRegistryServices } from "../../src/session/registry.js";
import type { RootOutcome } from "../../src/session/window.js";
import { testPlatformOutsideRepository } from "./platform.js";

/** The clock the window engine tests read: pinned, so no lint depends on the wall clock. */
export const NOW = DateTime.makeUnsafe("2026-12-07T00:00:00Z");

/** A read of one file held at a gate. */
export interface FileGate {
	/** The platform whose first read of the file stops at the gate until `release` is completed. */
	readonly platform: Layer.Layer<SessionRegistryServices>;
	/** Completed when the first read of the file has reached the gate. */
	readonly arrived: Deferred.Deferred<void>;
	/** Complete it to let the held read carry on. */
	readonly release: Deferred.Deferred<void>;
}

/**
 * {@link testPlatformOutsideRepository} where the first read of `file` (`readFile` or `readFileString`) stops until the returned `release` is
 * completed: a test holds a config read in flight, with the engine part-way through resolving a folder.
 */
export const gatedPlatform = (file: string): Effect.Effect<FileGate> =>
	Effect.gen(function* () {
		const arrived = yield* Deferred.make<void>();
		const release = yield* Deferred.make<void>();
		let held = false;
		const hold = <A, E, R>(path: string, read: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
			Effect.suspend(() => {
				if (path !== file || held) return read;
				held = true;
				return Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.andThen(read));
			});
		const gated = Layer.effect(
			FileSystem.FileSystem,
			Effect.map(
				FileSystem.FileSystem,
				(fs): FileSystem.FileSystem => ({
					...fs,
					readFile: (path) => hold(path, fs.readFile(path)),
					readFileString: (path, encoding) => hold(path, fs.readFileString(path, encoding)),
				}),
			),
		);
		return { platform: Layer.provideMerge(gated, testPlatformOutsideRepository()), arrived, release };
	});

/** The `Validated` outcome of a revalidate; any other outcome fails the test that asked for it. */
export const validatedOf = (outcome: RootOutcome): Extract<RootOutcome, { readonly _tag: "Validated" }> => {
	if (outcome._tag !== "Validated") throw new Error(`expected a Validated outcome, got ${outcome._tag}`);
	return outcome;
};
