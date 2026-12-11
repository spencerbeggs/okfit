import { assert, describe, it } from "@effect/vitest";
import type { Diagnostic } from "@okfit/core";
import { CoreChecks, LintCode } from "@okfit/core";
import { Provenance } from "@okfit/profiles";
import { Schema } from "effect";
import { BUILTIN_CHECKS, PRODUCER_ORDER, placeByProducer, rankOf } from "../../src/checks/registry.js";
import { finding } from "../utils/checks.js";

describe("the registry", () => {
	it("registers broken-links first, then provenance's two checks; every code they list is a lint code the producer order places", () => {
		assert.deepStrictEqual(BUILTIN_CHECKS, [CoreChecks.brokenLinks, Provenance.bodyCheck, Provenance.gitCheck]);
		for (const check of BUILTIN_CHECKS) {
			for (const code of check.codes) assert.isBelow(rankOf(code), PRODUCER_ORDER.length, code);
		}
	});

	it("the producer order lists each code once, and every one is a lint code", () => {
		assert.strictEqual(new Set(PRODUCER_ORDER).size, PRODUCER_ORDER.length);
		const isLintCode = Schema.is(LintCode);
		for (const code of PRODUCER_ORDER) assert.isTrue(isLintCode(code), code);
		// The rules run in this order and the provenance lint follows them.
		assert.strictEqual(PRODUCER_ORDER[0], "config-unknown-key");
		assert.strictEqual(PRODUCER_ORDER.at(-1), "generated-at-drift");
		assert.isBelow(rankOf("footnote-undefined"), rankOf("broken-links"));
		assert.isBelow(rankOf("broken-links"), rankOf("superseded-by-orphan"));
	});

	describe("placeByProducer", () => {
		const at = (code: Diagnostic["code"]) => finding("x.md", code, code);
		const codes = (list: ReadonlyArray<Diagnostic>) => list.map(({ code }) => code);

		it("puts a check's findings after the last coarse finding that ranks no later, among unlisted ones too", () => {
			const coarse = [
				at("frontmatter-missing"),
				at("unknown-type"),
				at("footnote-undefined"),
				at("superseded-by-orphan"),
				at("resource-ignored"),
			];
			const placed = placeByProducer(coarse, [at("broken-links"), at("broken-links")]);
			assert.deepStrictEqual(codes(placed), [
				"frontmatter-missing",
				"unknown-type",
				"footnote-undefined",
				"broken-links",
				"broken-links",
				"superseded-by-orphan",
				"resource-ignored",
			]);
		});

		it("puts them first when nothing ranks before them, and returns the lint itself when there is nothing to place", () => {
			const coarse = [at("missing-index"), at("stale")];
			assert.deepStrictEqual(codes(placeByProducer(coarse, [at("broken-links")])), [
				"broken-links",
				"missing-index",
				"stale",
			]);
			assert.strictEqual(placeByProducer(coarse, []), coarse);
		});

		it("places them after the leading load-time findings, whatever else the lint holds", () => {
			const coarse = [
				at("value-malformed"),
				at("frontmatter-missing"),
				at("superseded-by-orphan"),
				at("verified-drift"),
			];
			// Nothing listed comes before them: they still follow the two findings the load gave.
			assert.deepStrictEqual(codes(placeByProducer(coarse, [at("broken-links")], 2)), [
				"value-malformed",
				"frontmatter-missing",
				"broken-links",
				"superseded-by-orphan",
				"verified-drift",
			]);
			// A lint of load-time findings and later producers only: they go before the later producers.
			const later = [at("value-malformed"), at("verified-drift")];
			assert.deepStrictEqual(codes(placeByProducer(later, [at("broken-links")], 1)), [
				"value-malformed",
				"broken-links",
				"verified-drift",
			]);
			// A lint that is all load-time findings.
			const only = [at("value-malformed")];
			assert.deepStrictEqual(codes(placeByProducer(only, [at("broken-links")], 1)), [
				"value-malformed",
				"broken-links",
			]);
		});

		it("keeps the findings of one slot in the order given, and lets a code that is not listed go last", () => {
			const coarse = [at("unknown-type"), at("stale")];
			const placed = placeByProducer(coarse, [at("verified-drift"), at("actor-email"), at("footnote-undefined")]);
			assert.deepStrictEqual(codes(placed), [
				"unknown-type",
				"actor-email",
				"footnote-undefined",
				"stale",
				"verified-drift",
			]);
		});
	});
});
