import type { AnyCheck, Diagnostic, LoadedBundle } from "@okfit/core";
import { CoreChecks, LintCode, OkfitConfig } from "@okfit/core";
import { Provenance } from "@okfit/profiles";
import { Schema } from "effect";

/**
 * The checks every engine runs, in registration order. In Engine 2a: core's `broken-links`, then provenance's two
 * `generated-at-drift` checks (the body digest per document, then git history for the bundle).
 *
 * @internal
 */
export const BUILTIN_CHECKS: ReadonlyArray<AnyCheck> = [
	CoreChecks.brokenLinks,
	Provenance.bodyCheck,
	Provenance.gitCheck,
];

/**
 * The codes of a report in the order the coarse step gives them: core's `LINT_RULES` order, then `generated-at-drift`.
 * A check's diagnostics are placed in the coarse lint by this order, so the stable sort of `render/sort.ts` sees them
 * where the step used to put them. A code that is not listed (a load-time code, a namespaced one) has no place of its
 * own.
 *
 * @internal
 */
export const PRODUCER_ORDER: ReadonlyArray<string> = [
	"config-unknown-key",
	"config-okf-version-stale",
	"unknown-type",
	"required-key-missing",
	"field-value-unknown",
	"require-verified-unmet",
	"verified-before-change",
	"status-missing",
	"non-concept-unlisted",
	"generated-missing",
	"computation-missing",
	"generated-at-future",
	"actor-prefix-unknown",
	"actor-email",
	"verified-actor-unknown",
	"footnote-source-unknown",
	"footnote-undefined",
	"broken-links",
	"superseded-by-orphan",
	"superseded-by-unresolved",
	"missing-index",
	"stale",
	"generated-at-drift",
];

/**
 * The position of a code in {@link PRODUCER_ORDER}; past the end for a code that is not listed.
 *
 * @internal
 */
export const rankOf = (code: string): number => {
	const at = PRODUCER_ORDER.indexOf(code);
	return at < 0 ? PRODUCER_ORDER.length : at;
};

const isLintCode = Schema.is(LintCode);

/**
 * How many findings lead the coarse lint as the load gave them: the bundle's own lint-coded diagnostics at a severity
 * that is not `off`, which `Validate.lint` puts ahead of every rule's output. Mirrors that function's first loop.
 *
 * @internal
 */
export const loadTimeCount = (bundle: LoadedBundle, config: OkfitConfig): number =>
	bundle.diagnostics.filter((entry) => isLintCode(entry.code) && OkfitConfig.severityFor(config, entry.code) !== "off")
		.length;

/**
 * Places the diagnostics checks produced in the coarse lint: each goes after the last coarse finding past the first
 * `lead` (the load-time ones) whose code is listed and does not rank after its own, or right after the `lead` findings
 * when there is none. A diagnostic keeps its place among the ones placed with it, and the coarse diagnostics keep theirs.
 * A code that is not listed goes last.
 *
 * @internal
 */
export const placeByProducer = (
	coarse: ReadonlyArray<Diagnostic>,
	fromChecks: ReadonlyArray<Diagnostic>,
	lead = 0,
): ReadonlyArray<Diagnostic> => {
	if (fromChecks.length === 0) return coarse;
	const slots = new Map<number, Array<Diagnostic>>();
	const slotOfRank = new Map<number, number>();
	const slotFor = (rank: number): number => {
		const held = slotOfRank.get(rank);
		if (held !== undefined) return held;
		let slot = rank >= PRODUCER_ORDER.length ? coarse.length : lead;
		if (rank < PRODUCER_ORDER.length) {
			for (let at = coarse.length - 1; at >= lead; at--) {
				const other = rankOf((coarse[at] as Diagnostic).code);
				if (other <= rank && other < PRODUCER_ORDER.length) {
					slot = at + 1;
					break;
				}
			}
		}
		slotOfRank.set(rank, slot);
		return slot;
	};
	for (const diagnostic of fromChecks) {
		const slot = slotFor(rankOf(diagnostic.code));
		const held = slots.get(slot);
		if (held === undefined) slots.set(slot, [diagnostic]);
		else held.push(diagnostic);
	}
	const placed: Array<Diagnostic> = [];
	for (let at = 0; at <= coarse.length; at++) {
		placed.push(...(slots.get(at) ?? []));
		if (at < coarse.length) placed.push(coarse[at] as Diagnostic);
	}
	return placed;
};
