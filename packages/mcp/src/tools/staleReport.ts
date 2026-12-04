import { ErrorText } from "@effected/kit";
import { ToolRefusal } from "@effected/mcp-kit";
import { Derive, OkfVersion } from "@okfit/core";
import type { Distribution } from "@okfit/engine";
import {
	collect,
	describeBundle,
	runStale,
	setDiagnostics,
	signalFor,
	staleSetEnvelope,
	toTrustDrift,
} from "@okfit/engine";
import { DateTime, Effect, Option } from "effect";
import { Tool } from "effect/ai";
import { McpToolError } from "../errors.js";
import { conflictingInputs, isBundleRefusal } from "../internal/bundleRefusal.js";
import { resolveNow } from "../internal/resolveNow.js";
import { loadContext, resolveSet } from "../internal/servedSet.js";
import { toolSignals } from "../internal/toolSignals.js";
import { toConceptSummary } from "../schema/ConceptSummary.js";
import type { StaleReportParams } from "../schema/tools.js";
import { StaleReportParams as Params, StaleReportSuccess } from "../schema/tools.js";
import { MCP_VERSION } from "../version.js";

const DESCRIPTION =
	"Lists stale or drifted concepts of one bundle (bundle, default the project's own), or with all: true of every bundle in `okfit stale --format json`'s shape. items: stale_after passed. malformed: stale_after unreadable. drifted: human-verified, content changed since. now: ISO-8601 with an offset, default the current time.";

/**
 * No `dependencies`: since Effect 4.1 a declared dependency becomes a
 * per-request `McpRequest<"Requires", S>` requirement. The platform services
 * the handler needs are captured once when `ToolsLayer` builds instead
 * (`toolkit.ts`), so the handler's own requirement channel is `never`.
 *
 * @public
 */
export const staleReport = Tool.make("stale_report", {
	description: DESCRIPTION,
	parameters: Params,
	success: StaleReportSuccess,
	failure: McpToolError,
})
	.annotate(Tool.Title, "Stale concepts")
	.annotate(Tool.Readonly, true)
	.annotate(Tool.Idempotent, true)
	.annotate(Tool.OpenWorld, false);

/**
 * The set's stale report: `okfit stale --format json`'s envelope over every present bundle, each item and malformed
 * value naming its bundle, plus the findings of the set itself. A bundle that fails to load is a refused call naming it.
 */
const staleSet = (projectRoot: string, params: StaleReportParams, distribution: Distribution | undefined) =>
	Effect.gen(function* () {
		const set = yield* resolveSet(projectRoot);
		const now = yield* resolveNow(params.now);
		const ran = yield* Effect.forEach(
			set.bundles.filter((entry) => entry.state === "present"),
			(entry) =>
				runStale({ root: entry.root, now }).pipe(
					Effect.map((result) => ({ entry, result })),
					Effect.mapError((cause) =>
						ToolRefusal.refuse(`bundle "${entry.name}": ${ErrorText.describe(cause)}`, {
							hint: `The bundle root "${entry.root}" could not be read; check the checkout holding bundle "${entry.name}".`,
						}),
					),
				),
		);
		// One bundle in the set: its root, profile and OKF version, as for a single-bundle project.
		const [sole] = set.bundles.length === 1 ? set.bundles : [];
		const soleLoaded = ran.find((r) => r.entry === sole)?.result.bundle;
		const envelope = staleSetEnvelope({
			okfitVersion: MCP_VERSION,
			producer: "@okfit/mcp",
			okfVersion: soleLoaded === undefined ? null : Option.getOrNull(OkfVersion.declared(soleLoaded)),
			root: sole === undefined ? set.projectRoot : sole.root,
			profile:
				sole === undefined || soleLoaded === undefined
					? null
					: Option.match(sole.profile, { onNone: () => null, onSome: (p) => p.name }),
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
			// exactOptionalPropertyTypes: omit the key rather than set it to undefined.
			...(distribution === undefined ? {} : { distribution }),
		});
		return { ...envelope, ...setDiagnostics(collect([], set.issues, [])) };
	});

/** @public */
export const handleStaleReport = (projectRoot: string, params: StaleReportParams, distribution?: Distribution) =>
	Effect.gen(function* () {
		if (params.all === true) {
			if (params.bundle !== undefined) return conflictingInputs(["all", "bundle"]);
			return yield* staleSet(projectRoot, params, distribution);
		}
		const ctx = yield* loadContext(projectRoot, params.bundle);
		if (isBundleRefusal(ctx)) return ctx;
		const now = yield* resolveNow(params.now);
		const signals = yield* toolSignals(ctx.bundle, ctx.config, now);
		const items = Derive.staleReport(ctx.bundle, now).flatMap((entry) => {
			const concept = ctx.bundle.concepts.get(entry.id);
			return concept === undefined
				? []
				: [
						{
							summary: toConceptSummary(concept, signalFor(signals, concept.id)),
							stale_after: DateTime.formatIso(entry.staleAfter),
							days_past: entry.daysPast,
						},
					];
		});
		const drifted = [...ctx.bundle.concepts.values()].flatMap((concept) => {
			const signal = signalFor(signals, concept.id);
			const drift = toTrustDrift(signal);
			return drift === null
				? []
				: [
						{
							summary: toConceptSummary(concept, signal),
							reason: drift.reason,
							edited_by: drift.edited_by,
							edited_at: drift.edited_at,
						},
					];
		});
		const malformed = Derive.malformedStaleAfter(ctx.bundle).map((entry) => ({ id: entry.id, stale_after: entry.raw }));
		return { bundle: ctx.name, as_of: DateTime.formatIso(now), items, malformed, drifted };
	});
