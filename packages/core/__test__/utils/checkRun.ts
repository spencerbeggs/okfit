import { DateTime, Effect } from "effect";
import type { LoadedBundle } from "../../src/Bundle.js";
import type { Check } from "../../src/Check.js";
import { CoreChecks } from "../../src/CoreChecks.js";
import type { Diagnostic } from "../../src/Diagnostic.js";
import { Graph } from "../../src/Graph.js";

/** A fixed instant for a check's `now`. */
export const CHECK_NOW = DateTime.makeUnsafe("2026-12-10T00:00:00Z");

/** The broken-links check run once per concept of `bundle` against the bundle's link targets, concatenated. */
export const brokenLinksOverConcepts = (bundle: LoadedBundle): Effect.Effect<ReadonlyArray<Diagnostic>, unknown> => {
	const targets = Graph.linkTargets(bundle);
	return Effect.forEach([...bundle.concepts.values()], (concept) =>
		CoreChecks.brokenLinks.run({
			root: bundle.root,
			file: concept.path,
			values: { document: { file: concept.path, diagnostics: [], concept }, targets },
			now: CHECK_NOW,
		}),
	).pipe(Effect.map((lists) => lists.flat()));
};

/** A check that reads nothing and reports nothing, for tests of `Check.make`'s own rules. */
export const emptyCheck = (overrides: Partial<Check<Record<string, never>, never>> = {}) => ({
	id: "x",
	codes: ["broken-links"],
	source: "core.lint" as const,
	scope: "document" as const,
	status: "implemented" as const,
	kind: "memoized" as const,
	reads: {},
	run: () => Effect.succeed([]),
	...overrides,
});
