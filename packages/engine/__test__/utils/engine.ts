import { NodeCrypto } from "@effect/platform-node";
import { Git } from "@effected/git";
import { GitFixture } from "@effected/git/testing";
import type { MemoryFileSystemFaults, MemoryFileSystemSeed } from "@effected/memfs";
import { MemoryFileSystem } from "@effected/memfs";
import { GitHistory } from "@okfit/profiles";
import type { FileSystem } from "effect";
import { DateTime, Deferred, Effect, Layer, Option, Path } from "effect";
import type { Digest } from "effect/crypto";
import type { BundleInputs, BundleOutcome, EngineChange, EngineEvent } from "../../src/engine/events.js";
import { collect, sort } from "../../src/render/sort.js";
import type { DiagnosticsByFile } from "../../src/session/diff.js";
import { groupByFile } from "../../src/session/diff.js";
import { withFallbackRange } from "../../src/session/range.js";
import type { RevalidateTier } from "../../src/session/tier.js";
import { run } from "../../src/validate/run.js";
import { ROOT, moduleConcept, sessionConfig } from "./bundle.js";

/** The clock every engine test reads: pinned, so no lint depends on the wall clock. */
export const NOW = DateTime.makeUnsafe("2026-10-01T00:00:00Z");

/** One bundle's fixed inputs; `root` defaults to the shared test bundle. */
export const inputsAt = (root = ROOT, overrides: Partial<BundleInputs> = {}): BundleInputs => ({
	root,
	projectRoot: "/repo",
	config: sessionConfig(),
	profile: Option.none(),
	...overrides,
});

/** A `BundlePinned` change. */
export const pinned = (inputs: BundleInputs): EngineChange => ({ _tag: "BundlePinned", inputs });

/** An event at the pinned clock; the tier defaults to `full`, `validate` to the engine's own default. */
export const eventOf = (
	changes: ReadonlyArray<EngineChange>,
	overrides: Partial<Omit<EngineEvent, "changes" | "now">> = {},
): EngineEvent => ({ changes, now: NOW, tier: "full", ...overrides });

/** The `Validated` outcome of a bundle; any other outcome fails the test with what it was. */
export const validatedOf = (outcome: BundleOutcome | undefined) => {
	if (outcome === undefined) throw new Error("no outcome for the bundle");
	if (outcome._tag !== "Validated") throw new Error(`expected Validated, got ${outcome._tag}`);
	return outcome;
};

/** A bundle of two concepts whose `a.md` links to `c.md`, which does not exist: one `broken-links` finding. */
export const BROKEN_SEED = (at = ROOT): MemoryFileSystemSeed => ({
	[`${at}/a.md`]: moduleConcept("A", "See [C](c.md)."),
	[`${at}/b.md`]: moduleConcept("B"),
});

/** A bundle of two concepts that both link to a file that does not exist. */
export const TWO_BROKEN_SEED: MemoryFileSystemSeed = {
	[`${ROOT}/a.md`]: moduleConcept("A", "See [C](c.md)."),
	[`${ROOT}/b.md`]: moduleConcept("B", "See [Z](z.md)."),
};

/**
 * What `run` gives for `inputs`, rendered the way the session renders it, written out by hand: the expectation a
 * pinned bundle's diagnostics are compared with.
 */
export const directDiagnostics = (inputs: BundleInputs, tier: RevalidateTier) =>
	run({
		root: inputs.root,
		projectRoot: inputs.projectRoot,
		config: inputs.config,
		profile: inputs.profile,
		now: NOW,
		skipProvenance: tier === "edit",
		skipUntracked: true,
	}).pipe(
		Effect.map(
			(result): DiagnosticsByFile =>
				groupByFile(
					sort(
						collect(result.report.conformance, result.report.lint, result.profileDiagnostics).map((diagnostic) =>
							withFallbackRange(result.bundle, diagnostic),
						),
					),
				),
		),
	);

/** The platform an engine needs, over a memfs volume: `Git` and `GitHistory` die on any call unless a layer stands in. */
export const enginePlatform = (
	seed: MemoryFileSystemSeed,
	options: {
		readonly faults?: MemoryFileSystemFaults;
		readonly git?: Layer.Layer<Git>;
		readonly history?: Layer.Layer<GitHistory>;
	} = {},
): Layer.Layer<FileSystem.FileSystem | Path.Path | Digest.Digest | Git | GitHistory> =>
	Layer.mergeAll(
		MemoryFileSystem.layerWith(seed, { faults: options.faults }),
		Path.layer,
		NodeCrypto.layerDigest,
		options.git ?? Git.layerTest({}),
		options.history ?? GitHistory.layerTest({}),
	);

/**
 * `Git` and `GitHistory` doubles that count every call made to either and then die, so a step that reaches the git
 * tier is counted and then stopped. The `Git` half is the kit's recorder with nothing stubbed: every member records its
 * call and dies naming itself.
 */
export const countingGit = (): {
	readonly git: Layer.Layer<Git>;
	readonly history: Layer.Layer<GitHistory>;
	readonly calls: () => number;
} => {
	const recorder = GitFixture.recorder();
	let historyCalls = 0;
	return {
		git: recorder.layerTest(),
		history: Layer.succeed(GitHistory, {
			pathLog: () =>
				Effect.suspend(() => {
					historyCalls += 1;
					return Effect.die("GitHistory.pathLog was reached");
				}),
		}),
		calls: () => recorder.calls.length + historyCalls,
	};
};

/** How many calls of a probed filesystem member were in flight at once. */
export interface InFlight {
	/** Calls made in all. */
	entries: number;
	/** Calls in flight now. */
	current: number;
	/** The most calls ever in flight at once. */
	max: number;
}

/**
 * A memfs fault map that makes `realPath` of `file` slow (it yields `turns` times before answering the path it was
 * given) and counts how many such calls were in flight at once. Loading a bundle resolves its root once, so a run of
 * steps that never overlap never has two calls in flight, and two that overlap do.
 */
export const slowRealPath = (
	file: string,
	turns = 25,
): { readonly faults: MemoryFileSystemFaults; readonly probe: InFlight } => {
	const probe: InFlight = { entries: 0, current: 0, max: 0 };
	const faults: MemoryFileSystemFaults = {
		realPath: (path) => {
			if (path !== file) return undefined;
			return Effect.gen(function* () {
				probe.entries += 1;
				probe.current += 1;
				probe.max = Math.max(probe.max, probe.current);
				for (let turn = 0; turn < turns; turn++) yield* Effect.yieldNow;
				return path;
			}).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						probe.current -= 1;
					}),
				),
			);
		},
	};
	return { faults, probe };
};

/**
 * A memfs fault map that holds the first `realPath` of `file` made while the gate is armed: it says it arrived, waits to be
 * released, then answers the path it was given. The gate starts armed; a test that must let earlier calls through sets
 * `gate.armed = false` first, and the gate disarms itself once it has held a call. Loading a bundle resolves its root once, so the gate holds that bundle's step for as
 * long as the test wants, with no count of turns to outlast. `probe` counts the calls in flight as {@link slowRealPath}
 * does.
 */
export const heldRealPath = (
	file: string,
): {
	readonly faults: MemoryFileSystemFaults;
	readonly probe: InFlight;
	readonly arrived: Deferred.Deferred<void>;
	readonly release: Deferred.Deferred<void>;
	readonly gate: { armed: boolean };
} => {
	const probe: InFlight = { entries: 0, current: 0, max: 0 };
	const gate = { armed: true };
	const arrived = Deferred.makeUnsafe<void>();
	const release = Deferred.makeUnsafe<void>();
	const faults: MemoryFileSystemFaults = {
		realPath: (path) => {
			if (path !== file) return undefined;
			return Effect.gen(function* () {
				probe.entries += 1;
				probe.current += 1;
				probe.max = Math.max(probe.max, probe.current);
				// Only one call is held: another (a step that did not wait) goes straight through and shows in `max`.
				if (gate.armed) {
					gate.armed = false;
					yield* Deferred.succeed(arrived, undefined);
					yield* Deferred.await(release);
				}
				return path;
			}).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						probe.current -= 1;
					}),
				),
			);
		},
	};
	return { faults, probe, arrived, release, gate };
};
