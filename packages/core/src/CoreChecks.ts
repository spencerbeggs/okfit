import { Effect } from "effect";
import { Check } from "./Check.js";
import type { DiagnosticRange } from "./Diagnostic.js";
import { Diagnostic } from "./Diagnostic.js";
import { Facts } from "./Facts.js";
import { Graph } from "./Graph.js";
import {
	anchorLabel,
	anchorMessage,
	danglingMessage,
	isAnchorChecked,
	selfAnchorFindings,
} from "./internal/checks/brokenLinks.js";

const finding = (file: string, message: string, position: DiagnosticRange | undefined): Diagnostic =>
	Diagnostic.make({
		file,
		code: "broken-links",
		severity: "error",
		message,
		...(position === undefined ? {} : { range: position }),
	});

/**
 * Core's own checks, ported from the lint rules one at a time.
 *
 * @internal
 */
export const CoreChecks = {
	/**
	 * `broken-links` for one document: each of its links whose target does not exist, each `#fragment` whose
	 * target heading is gone, and each self-anchor with no heading. Reads the document and the bundle's link
	 * targets, so it reruns for a document when its own text or a path or heading slug elsewhere changed. A
	 * `ParsedFile` that is not a concept yields nothing. Every finding is an `error`; the runner re-severities by code.
	 */
	brokenLinks: Check.make({
		id: "broken-links",
		codes: ["broken-links"],
		source: "core.lint",
		scope: "document",
		status: "implemented",
		kind: "memoized",
		reads: { document: Facts.Document, targets: Facts.LinkTargets },
		run: ({ values: { document, targets } }) =>
			Effect.sync(() => {
				const concept = document.concept;
				if (concept === undefined) return [];
				const edges = Graph.documentEdges(concept, targets);
				const dangling = edges
					.filter((edge) => edge.kind === "missing")
					.map((edge) => finding(concept.path, danglingMessage(edge.data.raw), edge.data.position));
				const anchors = edges.flatMap((edge) => {
					const slugs = targets.slugs.get(edge.to);
					if (!isAnchorChecked(edge) || !targets.concepts.has(edge.to) || slugs === undefined) return [];
					const message = anchorMessage(edge.data.raw, slugs, anchorLabel(edge.data.field));
					return message === undefined ? [] : [finding(concept.path, message, edge.data.position)];
				});
				const own = selfAnchorFindings(concept).map(({ message, position }) =>
					finding(concept.path, message, position),
				);
				return [...dangling, ...anchors, ...own];
			}),
	}),
};
