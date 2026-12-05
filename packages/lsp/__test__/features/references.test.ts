import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { Published } from "../utils/harness.js";
import { makeSetHarness } from "../utils/setHarness.js";

/** The named-reference lints of a mounted bundle, published through the whole server over a copied bundle set. */

const ORDERS = "mounts/notes/api/endpoints/orders.md";
const REFERENCE_CODES = ["reference-missing", "reference-not-mounted", "reference-undeclared"];

const referenceCodes = (published: Published): ReadonlyArray<string> =>
	published.diagnostics
		.map((diagnostic) => String(diagnostic.code))
		.filter((code) => code.startsWith("reference-"))
		.sort();

describe("reference lints through the server", () => {
	it.live("a mounted bundle's named references are checked against the whole set", () =>
		Effect.gen(function* () {
			const h = yield* makeSetHarness;
			yield* h.open(ORDERS);
			const published = yield* h.drainUntil(
				(candidate) => candidate.uri === h.uriOf(ORDERS) && referenceCodes(candidate).length > 0,
				"20 seconds",
			);
			const codes = referenceCodes(published);
			assert.isTrue(codes.every((code) => REFERENCE_CODES.includes(code)));
			assert.include(codes, "reference-missing");
		}).pipe(Effect.scoped),
	);
});
