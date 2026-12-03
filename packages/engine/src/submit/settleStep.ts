import type { Redacted } from "effect";
import { Effect, Option } from "effect";
import type { BundleSet, CheckoutEntry } from "../config/set.js";
import type { SettleOutcome, SettleReport } from "../settle/outcome.js";
import { settleCheckouts, signInBackground } from "../settle/run.js";
import { printable } from "./edits.js";
import type { PullRequestStanding } from "./github.js";
import type { InFlightEntry } from "./inflight.js";
import { isTopic } from "./policy.js";

/**
 * The foreground settle a pull-request submit runs for its own checkout before its in-flight check, inside the lock the
 * submit already holds (`lockHeld`). Never a drop. Its reports are read only to explain an entry it could not move.
 *
 * @internal
 */
export const settleFirst = (set: BundleSet, checkout: CheckoutEntry, token: Option.Option<Redacted.Redacted<string>>) =>
	settleCheckouts(set, {
		names: [checkout.name],
		mode: "foreground",
		signInBackground: signInBackground(set),
		lockHeld: true,
		token,
	}).pipe(
		// The name is the set's own, so it is always declared.
		Effect.catchTag("UnknownCheckoutError", () => Effect.succeed<ReadonlyArray<SettleReport>>([])),
	);

/** Why settle left an entry: its own fixed reason, or the step and message of its failure. */
const reasonOf = (report: SettleReport | undefined, outcome: SettleOutcome | undefined): string => {
	if (outcome?._tag === "NeedsResolution") return outcome.reason;
	if (outcome?._tag === "Failed") return `${printable(outcome.operation)}: ${printable(outcome.message)}`;
	if (outcome?._tag === "NeedsForeground") return `it needs a foreground run to ${outcome.action}`;
	if (report?._tag === "Refused") return `settle was refused (${report.code})`;
	if (report?._tag === "Busy") return "another okfit run holds the checkout";
	return "settle reported nothing for it";
};

/**
 * The `unsettled` refusal's message: each entry whose pull request merged or closed and that the settle step left in
 * the record, with settle's reason (its fixed phrase, or the failed step), and the command that shows the rest.
 *
 * @internal
 */
export const unsettledMessage = (
	checkout: string,
	stuck: ReadonlyArray<{ readonly entry: InFlightEntry; readonly standing: PullRequestStanding }>,
	reports: ReadonlyArray<SettleReport>,
): string => {
	const report = reports[0];
	const outcomes = report?._tag === "Settled" ? report.outcomes : [];
	const each = stuck.map(({ entry, standing }) => {
		const named = isTopic(entry.topic) ? entry.topic : "an entry whose topic is not a topic";
		const outcome = isTopic(entry.topic) ? outcomes.find((candidate) => candidate.topic === entry.topic) : undefined;
		const pr = Option.match(entry.pr, { onNone: () => "", onSome: (n) => ` #${n}` });
		const move = standing === "merged" ? "land" : "withdraw";
		return `the pull request${pr} of ${named} is ${standing} but still in flight: settle could not ${move} it (${reasonOf(report, outcome)})`;
	});
	return `${each.join("; ")}; run okfit bundles settle ${printable(checkout)} to see why, then submit again`;
};
