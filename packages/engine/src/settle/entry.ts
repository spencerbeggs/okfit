import { Git } from "@effected/git";
import type { PullRequestInfo } from "@effected/github";
import { PullRequest } from "@effected/github";
import { Effect, Option, Result } from "effect";
import { MountGitError } from "../mounts/plumbing.js";
import { OBJECT_ID, failWith, inCheckout, printable } from "../submit/edits.js";
import type { HeadChecks, SettleStanding } from "../submit/github.js";
import { SubmitGitHub, checkName, classifyForSettle } from "../submit/github.js";
import type { InFlightEntry, InFlightRecordError } from "../submit/inflight.js";
import type { SubmitRefusal } from "../submit/policy.js";
import { isTopic } from "../submit/policy.js";
import type { Signing } from "../submit/signing.js";
import type { SettleJob } from "./change.js";
import { dropTracking, fetchTip, hasNamespace, validateEntry } from "./change.js";
import type { Ledger } from "./ledger.js";
import type { SettleMode, SettleOutcome } from "./outcome.js";
import { REASONS, storedReason } from "./outcome.js";
import { rebuildEntry } from "./rebuild.js";

/** The cap on rebuild pushes and on auto-merge re-requests, per entry. */
export const CAP = 3;

/**
 * What one settle run of a checkout shares across its entries.
 *
 * @internal
 */
export interface SettleRun {
	/** The checkout's job, its `base` the fetched followed branch; `signing` is resolved per repair. */
	readonly job: SettleJob;
	readonly mode: SettleMode;
	readonly signInBackground: boolean;
	readonly signTimeoutMillis: number;
	readonly ledger: Ledger;
	/** Removes the checkout's paths, the token and credentials from a message. */
	readonly scrub: (text: string) => string;
	/** How a repair commit is signed, resolved once on first use. */
	readonly signing: Effect.Effect<Signing, SubmitRefusal, Git>;
}

/**
 * Where one entry goes after its remote half: an outcome now, or a checkout move only a foreground run makes.
 *
 * @internal
 */
export type Step =
	| { readonly _tag: "Done"; readonly outcome: SettleOutcome }
	| { readonly _tag: "Land"; readonly index: number }
	| { readonly _tag: "Withdraw"; readonly index: number }
	| { readonly _tag: "Resolve"; readonly index: number; readonly paths: ReadonlyArray<string> };

/** The topic an outcome names: the record's own only when it is a topic. */
export const shownTopic = (entry: InFlightEntry): string => (isTopic(entry.topic) ? entry.topic : "entry");

/** The pull request number an outcome names: a positive safe integer, else `0`. */
export const shownPr = (entry: InFlightEntry): number =>
	Option.match(entry.pr, { onNone: () => 0, onSome: (n) => (Number.isSafeInteger(n) && n > 0 ? n : 0) });

const done = (outcome: SettleOutcome): Step => ({ _tag: "Done", outcome });

/** One entry while a run settles it: its current value, and the record writes and outcomes made from it. */
const entryContext = (run: SettleRun, index: number, read: InFlightEntry) => {
	let entry = read;
	const writes = run.mode !== "check";
	const topic = () => shownTopic(entry);
	const pr = () => shownPr(entry);
	const save = (next: InFlightEntry): Effect.Effect<void, InFlightRecordError> =>
		Effect.suspend(() => {
			entry = next;
			return writes ? run.ledger.update(index, next) : Effect.void;
		});
	return {
		index,
		writes,
		get entry() {
			return entry;
		},
		topic,
		pr,
		save,
		/** Marks the entry `needs-resolution` (unless the run only reads) and reports it. */
		mark: (reason: string, paths: ReadonlyArray<string> = [], check = Option.none<string>()) =>
			save({ ...entry, state: "needs-resolution", reason: Option.some(reason), conflictPaths: paths }).pipe(
				Effect.as(done({ _tag: "NeedsResolution", topic: topic(), pr: pr(), reason, paths, check })),
			),
		needsForeground: (action: "land" | "resolve" | "withdraw" | "sign") =>
			done({ _tag: "NeedsForeground", topic: topic(), pr: pr(), action }),
		waiting: (on: "queue" | "checks" | "approval") => done({ _tag: "Waiting", topic: topic(), pr: pr(), on }),
		outcome: (tag: "Repaired" | "Requeued") => done({ _tag: tag, topic: topic(), pr: pr() }),
	};
};

type EntryContext = ReturnType<typeof entryContext>;

/**
 * Settles the entry at `index` as far as its pull request's state and the run's mode allow: reads, the lease push,
 * the auto-merge re-request and the record's marks. A checkout move is handed back as a `Land`, `Withdraw` or
 * `Resolve` step, only in a foreground run; any other mode reports `NeedsForeground`. Fails typed for a step that
 * failed; the caller turns that into `Failed`.
 *
 * @internal
 */
export const settleEntry = (run: SettleRun, index: number) =>
	Effect.gen(function* () {
		const { job, mode, ledger } = run;
		const pulls = yield* PullRequest;
		const access = yield* SubmitGitHub;
		const read = ledger.at(index);
		if (read === undefined) return yield* Effect.die("settle: an entry was settled after it was removed");
		const it = entryContext(run, index, read);
		const foreground = mode === "foreground";

		// Every record value is attacker-controllable: nothing is read or fetched for an entry before it passes.
		if (!hasNamespace(job.policy.branchPattern)) return yield* it.mark(REASONS.noNamespace);
		if (Result.isFailure(yield* Effect.result(validateEntry(job, it.entry)))) return yield* it.mark(REASONS.badEntry);

		// The pull request: the recorded number, else the open one from the entry's branch.
		if (it.pr() === 0) {
			const open = (yield* pulls.listMergeStates({ head: it.entry.branch }))[0];
			if (open === undefined) return yield* it.mark(REASONS.noPullRequest);
			yield* it.save({ ...it.entry, pr: Option.some(open.pullRequest.number) });
			if (it.pr() === 0) return yield* it.mark(REASONS.notOurs);
		}
		const number = it.pr();
		const [info, mergeState] = yield* Effect.all([pulls.get(number), pulls.mergeState(number)]);
		if (info.number !== number || info.head !== it.entry.branch || info.base !== job.followed) {
			return yield* it.mark(REASONS.notOurs);
		}
		const quiet =
			info.merged ||
			info.state === "closed" ||
			Option.isSome(mergeState.mergeQueueEntry) ||
			mergeState.mergeStateStatus === "DIRTY";
		const checks: HeadChecks = quiet ? { failedRequired: [] } : yield* access.headChecks(number, info.headSha);
		const standing: SettleStanding = classifyForSettle(
			{ pullRequest: info, mergeState },
			checks,
			job.policy.merge === "auto-squash",
		);
		const failedCheck = Option.map(Option.fromNullishOr(checks.failedRequired[0]), checkName);

		// A version 1 entry takes the pull request's head as its pushed commit, only while that is one commit.
		if (it.writes && standing !== "merged" && Option.isNone(it.entry.pushedCommit)) {
			const adopted = yield* adoptHead(job, it.entry, info);
			if (Option.isSome(adopted)) yield* it.save({ ...it.entry, pushedCommit: adopted });
		}

		// Marked earlier and still open: reported again as it stands, nothing redone.
		if (it.entry.state === "needs-resolution" && standing !== "merged" && standing !== "closed") {
			return done({
				_tag: "NeedsResolution",
				topic: it.topic(),
				pr: number,
				reason: storedReason(it.entry.reason),
				paths: it.entry.conflictPaths.map(printable),
				check: standing === "check-failed" ? failedCheck : Option.none(),
			});
		}

		switch (standing) {
			case "merged":
				return foreground ? ({ _tag: "Land", index } satisfies Step) : it.needsForeground("land");
			case "closed":
				if (!foreground) return it.needsForeground("withdraw");
				if (it.entry.localCommit === "" && Option.isNone(it.entry.pushedCommit))
					return yield* it.mark(REASONS.noCommit);
				return { _tag: "Withdraw", index } satisfies Step;
			case "queued":
				return it.waiting("queue");
			case "awaiting-checks":
				return it.waiting("checks");
			case "awaiting-approval":
				return it.waiting("approval");
			case "check-failed":
				return yield* it.mark(REASONS.checkFailed, [], failedCheck);
			case "dequeued": {
				if (!it.writes || it.entry.requeues >= CAP) return it.waiting("checks");
				const requested = yield* Effect.result(pulls.setAutoMerge(info, "squash"));
				// Counted whether or not GitHub took it, so a request it keeps refusing is still bounded.
				yield* it.save({ ...it.entry, requeues: it.entry.requeues + 1 });
				return Result.isSuccess(requested)
					? it.outcome("Requeued")
					: done({
							_tag: "Failed",
							topic: it.topic(),
							operation: "auto-merge",
							message: "GitHub refused the auto-merge request",
						});
			}
			case "conflicting":
				return yield* repair(run, it);
		}
	});

/**
 * The pull request's head as a version 1 entry's pushed commit: fetched from the checkout's origin, the same commit
 * GitHub reports, and exactly one commit beyond the fetched base. None otherwise; the lease's own guards still
 * decide any push. The tracking ref the fetch writes is removed again.
 */
const adoptHead = (job: SettleJob, entry: InFlightEntry, info: PullRequestInfo) =>
	Effect.gen(function* () {
		if (!OBJECT_ID.test(info.headSha)) return Option.none<string>();
		const tip = yield* fetchTip(job, job.dir, entry.branch).pipe(Effect.ensuring(dropTracking(job, entry.branch)));
		if (Option.isNone(tip) || tip.value !== info.headSha) return Option.none<string>();
		const git = yield* Git;
		const counted = yield* git
			.aheadBehind(job.dir, job.base, tip.value)
			.pipe(inCheckout, Effect.mapError(failWith(job.checkout, job.dir, "", "adopt-head")));
		return counted.behind === 1 ? tip : Option.none<string>();
	});

/**
 * The reason for a refusal the rebuild makes about the entry or its pull request (fixed messages of `validateEntry`,
 * `entryPatch` and the lease); `undefined` for any other failure, which stays a failure.
 */
const refusedReason = (error: unknown): string | undefined => {
	if (!(error instanceof MountGitError)) return undefined;
	switch (error.operation) {
		case "entry":
			return REASONS.badEntry;
		case "entry-commit":
			return REASONS.noCommit;
		case "rebuild-outside-roots":
			return REASONS.outsideRoots;
		case "lease":
			if (error.message === "the entry records no pushed commit to lease against") return REASONS.noCommit;
			if (error.message === "the entry records no pull request") return REASONS.noPullRequest;
			if (error.message === "the pull request is not this repository's for the entry's branch") return REASONS.notOurs;
			return undefined;
		default:
			return undefined;
	}
};

/** A conflicting pull request: the rebuild and lease push, bounded, and what its result calls for. */
const repair = (run: SettleRun, it: EntryContext) =>
	Effect.gen(function* () {
		const { job, mode } = run;
		if (mode === "check") return it.waiting("checks");
		if (it.entry.repairs >= CAP) return yield* it.mark(REASONS.repairCap);
		if (Option.isNone(it.entry.pushedCommit)) return yield* it.mark(REASONS.noCommit);
		if (mode === "remote-only" && job.policy.sign && !run.signInBackground) return it.needsForeground("sign");
		const signing = yield* run.signing;
		const attempt = yield* Effect.result(
			rebuildEntry({ ...job, signing }, it.entry, { extra: Option.none(), signTimeoutMillis: run.signTimeoutMillis }),
		);
		if (Result.isFailure(attempt)) {
			const reason = refusedReason(attempt.failure);
			return reason === undefined ? yield* Effect.fail(attempt.failure) : yield* it.mark(reason);
		}
		const rebuilt = attempt.success;
		switch (rebuilt._tag) {
			case "Pushed": {
				// A re-request the policy asks for that did not take counts against the re-request cap.
				const missed = job.policy.merge === "auto-squash" && !rebuilt.autoMerge ? 1 : 0;
				yield* it.save({
					...it.entry,
					pushedCommit: Option.some(rebuilt.pushedCommit),
					repairs: it.entry.repairs + 1,
					requeues: it.entry.requeues + missed,
				});
				return it.outcome("Repaired");
			}
			case "Conflict":
				return mode === "foreground"
					? ({ _tag: "Resolve", index: it.index, paths: rebuilt.paths.map(printable) } satisfies Step)
					: it.needsForeground("resolve");
			case "Invalid":
				return yield* it.mark(REASONS.invalid);
			case "Foreign":
				return yield* it.mark(REASONS.foreign);
			case "InQueue":
				return it.waiting("queue");
			case "NotOpen":
				return it.waiting("checks");
			case "SigningUnavailable":
				return it.needsForeground("sign");
			case "Nothing": {
				// The base already holds the change: landed, or about to.
				const info = yield* (yield* PullRequest).get(it.pr());
				if (!info.merged) return it.waiting("checks");
				return mode === "foreground" ? ({ _tag: "Land", index: it.index } satisfies Step) : it.needsForeground("land");
			}
		}
	});
