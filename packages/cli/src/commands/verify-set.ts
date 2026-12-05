import { CliExit, CliFormat, Doc } from "@effected/cli-kit";
import type { Distribution } from "@effected/kit";
import type { BundleEntry, BundleSet, VerifyBundlePlan, VerifySetPlan } from "@okfit/engine";
import {
	VerifyBatchEnvelope,
	loadPickerCandidates,
	loadStaleCandidates,
	planVerifySet,
	refusedBatchEnvelope,
	repositoryTrustFor,
	runVerifyBatch,
	runVerifyIds,
	verifyBatchEnvelope,
} from "@okfit/engine";
import type { DateTime } from "effect";
import { Cause, Console, Effect, Path, Predicate, Runtime, Schema } from "effect";
import { renderFailure } from "../errors.js";
import { bundleHeading, printSkipped } from "../internal/bundle-set.js";
import { perBundle } from "../internal/per-bundle.js";
import { displayRoot } from "../render/human.js";
import { oneLine } from "../render/text.js";
import { humanVerifyBatchDoc, refusalLine } from "../render/verify.js";
import { CLI_VERSION } from "../version.js";
import type { PickedConcepts, PickerSource } from "./verify-picker.js";
import { pickConcepts } from "./verify-picker.js";

/** What a bundle's batch or id-list write printed, as the human text of a one-bundle run. */
const printWritten = (result: {
	readonly by: string;
	readonly at: string;
	readonly dryRun: boolean;
	readonly verified: ReadonlyArray<{ readonly id: string; readonly fragment: string }>;
	readonly skipped: Parameters<typeof humanVerifyBatchDoc>[0]["skipped"];
}) =>
	Doc.print(
		humanVerifyBatchDoc({
			by: result.by,
			at: result.at,
			dryRun: result.dryRun,
			verified: result.verified,
			skipped: result.skipped,
		}),
	);

/** A bundle of a plan that refuses the user. */
type RefusedPlan = Extract<VerifyBundlePlan, { readonly _tag: "Refused" }>;

/** The longest message a refused envelope carries, as the engine's own plan messages are capped. */
const MESSAGE_CAP = 500;

/** The code a typed failure exits with: its own marker, else `3`, the CLI's fallback for a typed failure. */
const exitCodeOf = (error: unknown): number => {
	const code = Predicate.hasProperty(error, Runtime.errorExitCode) ? error[Runtime.errorExitCode] : undefined;
	return typeof code === "number" ? code : 3;
};

/**
 * Renders a bundle writer's typed failure on stderr through {@link renderFailure}, as the program's own failure report
 * does for a one-bundle run, and answers the exit code it deserves.
 */
const reportFailure = (error: unknown): Effect.Effect<number> =>
	Effect.gen(function* () {
		const exitCode = exitCodeOf(error);
		const lines = renderFailure(error, {
			cause: Cause.fail(error),
			isDefect: false,
			isCancelled: false,
			isNotInteractive: false,
			defaultLines: [],
			lines: () => [],
			exitCode,
		});
		for (const line of lines) yield* Console.error(line);
		return exitCode;
	});

/**
 * What a run with no target plans over `entries`: who the user is in each bundle and what they could verify.
 *
 * @remarks
 * One bundle is the one-bundle run it always was: the plan is made as a dry run, so access never refuses it (a
 * read-only bundle is refused by its writer after the pick, as before), and a bundle whose identity or load fails
 * fails the run with that typed failure and its exit code, not with a refusal line. Several bundles are planned for
 * real: one that refuses the user is `Refused` and the others go on.
 */
export const planFor = (options: {
	readonly set: BundleSet;
	readonly entries: ReadonlyArray<BundleEntry>;
	readonly candidates: "unverified" | "stale";
	readonly dryRun: boolean;
	readonly at: DateTime.Utc;
	readonly now: DateTime.Utc;
}) =>
	Effect.gen(function* () {
		const [only, ...others] = options.entries;
		if (only === undefined || others.length > 0) return yield* planVerifySet(options);
		const plan = yield* planVerifySet({ ...options, dryRun: true });
		if (plan.bundles[0]?._tag !== "Refused") return plan;
		// The plan keeps a message, not the failure: read the rows once more and let that failure out as it always did.
		const input = {
			bundleRoot: only.root,
			projectRoot: only.projectRoot,
			config: only.config,
			now: options.now,
			at: options.at,
		};
		yield* (options.candidates === "stale" ? loadStaleCandidates(input) : loadPickerCandidates(input)).pipe(
			repositoryTrustFor(only),
		);
		return yield* Effect.die(new Error(`verify plan refused bundle "${only.name}" but its rows then read`));
	});

/**
 * Picks over `plan`, then attests each bundle's picks in its own bundle, in set order, under a heading per bundle when
 * the plan covers several.
 *
 * @remarks
 * The picker never sets an exit code, so the refusals' codes are set here, once it has resolved (a read-only bundle's
 * is `0`). A bundle whose write fails is rendered under its heading and the others are still written. Fails
 * `Cancelled` on Esc or a "no" and `NotInteractive` when no screen can mount, writing nothing.
 */
export const verifyPicked = (options: {
	readonly set: BundleSet;
	readonly plan: VerifySetPlan;
	readonly source: Pick<PickerSource, "empty" | "message">;
	readonly at: DateTime.Utc;
	readonly now: DateTime.Utc;
	readonly dryRun: boolean;
	/** `okfit stale --verify`: roll `stale_after` forward in the same write. */
	readonly refreshStaleAfter: boolean;
}) =>
	Effect.gen(function* () {
		const picked: PickedConcepts | undefined = yield* pickConcepts(
			{ set: options.set },
			{ plan: Effect.succeed(options.plan), ...options.source },
		);
		for (const bundle of options.plan.bundles) {
			if (bundle._tag === "Refused") yield* CliExit.set(bundle.exitCode);
		}
		if (picked === undefined) return;
		const write = (entry: BundleEntry, ids: ReadonlyArray<string>) =>
			runVerifyIds({
				entry,
				bundleRoot: entry.root,
				projectRoot: entry.projectRoot,
				config: entry.config,
				at: options.at,
				now: options.now,
				dryRun: options.dryRun,
				ids,
				promote: picked.promote,
				...(options.refreshStaleAfter ? { refreshStaleAfter: true } : {}),
			});
		const [only] = picked.bundles;
		if (options.plan.bundles.length === 1 && only !== undefined) {
			// The one-bundle run it always was: a failed write is the program's failure, with its own exit code.
			yield* printWritten(yield* write(only.entry, only.ids));
			return;
		}
		const path = yield* Path.Path;
		// `perBundle` heads a result only when several bundles were picked; a plan over several still names its one.
		const lone = picked.bundles.length === 1;
		const heading = (entry: BundleEntry) => (lone ? Console.log(bundleHeading(options.set, entry, path)) : Effect.void);
		const byEntry = new Map(picked.bundles.map((bundle) => [bundle.entry, bundle]));
		yield* perBundle({
			set: options.set,
			entries: picked.bundles.map((bundle) => bundle.entry),
			run: (entry) => write(entry, byEntry.get(entry)?.ids ?? []),
			print: (entry, result) => Effect.andThen(heading(entry), printWritten(result)),
			onFailure: (entry, error) => Effect.andThen(heading(entry), reportFailure(error)),
		});
	});

/** The marker `verifyBatched` fails a bundle's run with when the plan refused that bundle. */
class Refusal {
	readonly _tag = "Refusal";
	constructor(readonly plan: RefusedPlan) {}
}

/**
 * `okfit verify --all` / `--type` over `entries`: one run of the one-bundle batch writer per bundle that accepts the
 * user, in set order.
 *
 * @remarks
 * One bundle is the one-bundle run it always was (its failure is the program's failure; its JSON is the bare object).
 * Several are planned first (`candidates: "none"`, so no bundle is read yet): a bundle that refuses the user is
 * skipped and reported with {@link refusalLine} and its exit code (a read-only one with `printSkipped`'s note and no
 * failure), and a bundle whose writer fails (one the plan called ready can still fail to load) is reported under its
 * heading; either way the later bundles still run and the highest code ends the process. With `--format json` several
 * bundles print an array of envelopes in set order, each naming its `bundle`, a refused or failed one as a refused
 * envelope carrying that bundle's own `exit_code`.
 */
export const verifyBatched = (options: {
	readonly set: BundleSet;
	readonly entries: ReadonlyArray<BundleEntry>;
	readonly types: ReadonlyArray<string>;
	readonly at: DateTime.Utc;
	readonly now: DateTime.Utc;
	readonly dryRun: boolean;
	readonly json: boolean;
	readonly cwd: string;
	readonly distribution: Distribution | undefined;
}) =>
	Effect.gen(function* () {
		const path = yield* Path.Path;
		const many = options.entries.length > 1;
		const distribution = options.distribution === undefined ? {} : { distribution: options.distribution };
		const write = (entry: BundleEntry) =>
			runVerifyBatch({
				entry,
				bundleRoot: entry.root,
				projectRoot: entry.projectRoot,
				config: entry.config,
				at: options.at,
				now: options.now,
				dryRun: options.dryRun,
				types: options.types,
			});
		type Written = Effect.Success<ReturnType<typeof write>>;

		const envelopeOf = (entry: BundleEntry, result: Written) => {
			const root = displayRoot(options.cwd, result.bundleRoot, path);
			return Schema.encodeSync(VerifyBatchEnvelope)(
				verifyBatchEnvelope({
					okfitVersion: CLI_VERSION,
					by: result.by,
					at: result.at,
					concepts: result.verified.map((verified) => ({ id: verified.id, path: `${root}/${verified.conceptPath}` })),
					skipped: result.skipped,
					dryRun: result.dryRun,
					// A run over one bundle is today's object, so only a run over several names its bundle.
					...(many ? { bundle: entry.name } : {}),
					...distribution,
				}),
			);
		};
		if (!many) {
			const [entry] = options.entries;
			if (entry === undefined) return;
			const result = yield* write(entry);
			if (options.json) yield* CliFormat.printJson(envelopeOf(entry, result), { indent: 0 });
			else yield* printWritten(result);
			return;
		}

		const plan = yield* planVerifySet({
			set: options.set,
			entries: options.entries,
			candidates: "none",
			dryRun: options.dryRun,
			at: options.at,
			now: options.now,
		});
		const planOf = new Map(plan.bundles.map((bundle) => [bundle.entry, bundle]));
		const refusedEnvelope = (
			entry: BundleEntry,
			refused: { reason: RefusedPlan["reason"]; message: string; exitCode: number },
		) =>
			Schema.encodeSync(VerifyBatchEnvelope)(
				refusedBatchEnvelope({
					okfitVersion: CLI_VERSION,
					bundle: entry.name,
					refused,
					dryRun: options.dryRun,
					...distribution,
				}),
			);

		if (options.json) {
			const envelopes: Array<unknown> = [];
			for (const bundle of plan.bundles) {
				if (bundle._tag === "Refused") {
					envelopes.push(
						refusedEnvelope(bundle.entry, {
							reason: bundle.reason,
							message: bundle.message,
							exitCode: bundle.exitCode,
						}),
					);
					yield* CliExit.set(bundle.exitCode);
					continue;
				}
				const outcome = yield* Effect.result(write(bundle.entry));
				if (outcome._tag === "Success") {
					envelopes.push(envelopeOf(bundle.entry, outcome.success));
					continue;
				}
				// A writer's failure is data too: the bundle could not be verified in, and the others still were.
				const exitCode = exitCodeOf(outcome.failure);
				envelopes.push(
					refusedEnvelope(bundle.entry, {
						reason: "unreadable",
						message: oneLine(String(outcome.failure)).slice(0, MESSAGE_CAP),
						exitCode,
					}),
				);
				yield* CliExit.set(exitCode);
			}
			yield* CliFormat.printJson(envelopes, { indent: 0 });
			return;
		}

		yield* perBundle({
			set: options.set,
			entries: options.entries,
			run: (entry) =>
				Effect.gen(function* () {
					const planned = planOf.get(entry);
					if (planned?._tag === "Refused") return yield* Effect.fail(new Refusal(planned));
					return yield* write(entry);
				}),
			print: (_entry, result) => printWritten(result),
			onFailure: (entry, error) =>
				error instanceof Refusal
					? error.plan.reason === "read-only"
						? Effect.as(printSkipped([entry]), error.plan.exitCode)
						: Effect.as(Console.error(refusalLine(options.set, error.plan, path)), error.plan.exitCode)
					: reportFailure(error),
		});
	});
