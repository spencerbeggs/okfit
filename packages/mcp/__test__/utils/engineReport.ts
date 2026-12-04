import { Git } from "@effected/git";
import { Timestamp } from "@okfit/core";
import {
	JsonEnvelope,
	StaleEnvelope,
	collect,
	collectSet,
	describeBundle,
	forDiagnostics,
	runSet,
	runStale,
	selectBundles,
	setDiagnostics,
	setEnvelope,
	staleSetEnvelope,
} from "@okfit/engine";
import { GitHistory } from "@okfit/profiles";
import { Effect, Layer, Option, Schema } from "effect";
import { resolveSet } from "../../src/internal/servedSet.js";
import { PlatformLayer } from "./harness.js";

const gitLayer = Layer.mergeAll(Git.layer, GitHistory.layer);

/** What `validate_bundle` leaves out of the comparison: the fields that name the producing front end. */
const withoutProducer = <A extends Record<string, unknown>>(envelope: A) => {
	const { okfit_version: _version, producer: _producer, distribution: _distribution, ...rest } = envelope;
	return rest;
};

/**
 * The report `okfit validate --format json` prints for the same project, built by the functions the CLI's handler
 * calls (`resolveBundleSet`, `selectBundles`, `runSet`, `collectSet`, `setEnvelope`), minus the producer fields. `bundle`
 * names one bundle (the CLI's `--bundle`); omitted, the run is over the whole set.
 */
export const cliValidateReport = (projectRoot: string, options: { readonly bundle?: string; readonly now: string }) =>
	Effect.gen(function* () {
		const now = yield* Schema.decodeUnknownEffect(Timestamp)(options.now);
		const set = yield* resolveSet(projectRoot);
		const bundles = yield* selectBundles(set, Option.fromNullishOr(options.bundle));
		const result = yield* runSet({ set, bundles, now });
		const named = options.bundle !== undefined;
		const collected = collectSet({ ...result, issues: named ? [] : result.issues });
		const envelope = setEnvelope({
			okfitVersion: "cli",
			producer: "okfit",
			set,
			result,
			collected,
			diagnostics: collected.diagnostics,
			exitCode: forDiagnostics(collected.diagnostics),
		});
		return withoutProducer(Schema.encodeSync(JsonEnvelope)(envelope) as Record<string, unknown>);
	}).pipe(Effect.provide(gitLayer), Effect.provide(PlatformLayer), Effect.orDie);

/** What `okfit stale --format json` prints for the whole set (`staleSetEnvelope` plus the set's own findings). */
export const cliStaleSetReport = (projectRoot: string, nowText: string) =>
	Effect.gen(function* () {
		const now = yield* Schema.decodeUnknownEffect(Timestamp)(nowText);
		const set = yield* resolveSet(projectRoot);
		const ran = yield* Effect.forEach(
			set.bundles.filter((entry) => entry.state === "present"),
			(entry) => Effect.map(runStale({ root: entry.root, now }), (result) => ({ entry, result })),
		);
		const envelope = staleSetEnvelope({
			okfitVersion: "cli",
			producer: "okfit",
			okfVersion: null,
			root: set.projectRoot,
			profile: null,
			now,
			perBundle: ran.map(({ entry, result }) => ({
				bundle: entry.name,
				concepts: result.bundle.concepts.size,
				items: result.items,
				malformed: result.malformed,
			})),
			bundles: set.bundles.map((entry) =>
				describeBundle(set.projectRoot, entry, ran.find((r) => r.entry === entry)?.result.bundle),
			),
			configSources: set.sources,
		});
		return withoutProducer(
			Schema.encodeSync(StaleEnvelope)({
				...envelope,
				...setDiagnostics(collect([], set.issues, [])),
			}) as Record<string, unknown>,
		);
	}).pipe(Effect.provide(Git.layer), Effect.provide(PlatformLayer), Effect.orDie);
