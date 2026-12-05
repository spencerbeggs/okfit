import { UntrustedText } from "@effected/kit";
import type { LoadedConcept } from "@okfit/core";
import { ConceptSummary as EngineConceptSummary, toConceptSummary as engineSummary } from "@okfit/engine";

import type { ConceptSignal } from "@okfit/profiles";

/**
 * The summary every list-like tool result carries. Defined in `@okfit/engine` so the CLI's `query` command and these
 * tools share one shape.
 *
 * @public
 */
export const ConceptSummary = EngineConceptSummary;
/** @public */
export type ConceptSummary = typeof ConceptSummary.Type;

/**
 * The engine's projection of one loaded concept, with `id` and `path` (names the bundle chose) stripped of line breaks,
 * controls, bidi and TAG characters, whichever bundle it is in.
 *
 * @public
 */
export const toConceptSummary = (concept: LoadedConcept, signal: ConceptSignal, bundle?: string): ConceptSummary => {
	const summary = engineSummary(concept, signal, bundle);
	return { ...summary, id: UntrustedText.verbatim(summary.id), path: UntrustedText.verbatim(summary.path) };
};
