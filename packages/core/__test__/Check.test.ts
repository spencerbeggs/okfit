import { assert, describe, it } from "@effect/vitest";
import { DateTime, Duration, Effect } from "effect";
import type { AnyCheck, CheckInput, CheckReads, Check as CheckType } from "../src/Check.js";
import { Check } from "../src/Check.js";
import { Facts } from "../src/Facts.js";

const base = {
	id: "x",
	source: "core.lint",
	scope: "document",
	status: "implemented",
	reads: {},
	run: () => Effect.succeed([]),
} as const;

describe("Check.make", () => {
	it("refuses an empty code list", () => {
		assert.throws(() => Check.make({ ...base, codes: [], kind: "memoized" }), /code/);
	});

	it("refuses an unknown unnamespaced code", () => {
		assert.throws(() => Check.make({ ...base, codes: ["not-a-code"], kind: "memoized" }), /not-a-code/);
	});

	it("accepts a lint code, a conformance code and a namespaced code", () => {
		const made = Check.make({
			...base,
			codes: ["broken-links", "frontmatter-unclosed", "software-project/example"],
			kind: "memoized",
		});
		assert.deepStrictEqual(made.codes, ["broken-links", "frontmatter-unclosed", "software-project/example"]);
	});

	it("accepts a namespaced code", () => {
		const made = Check.make({
			...base,
			id: "software-project/example",
			codes: ["software-project/example"],
			kind: "memoized",
		});
		assert.strictEqual(made.id, "software-project/example");
	});

	it("a memoized check cannot declare refresh", () => {
		const declare = () =>
			// @ts-expect-error a memoized check has no refresh policy
			Check.make({ ...base, codes: ["broken-links"], kind: "memoized", refresh: { maxAge: Duration.hours(1) } });
		assert.throws(declare, /memoized/);
	});

	it("an opaque check may declare refresh, as maxAge or as a policy over facts", () => {
		const byAge = Check.make({
			...base,
			codes: ["broken-links"],
			kind: "opaque",
			refresh: { maxAge: Duration.hours(6) },
		});
		assert.isDefined(byAge.refresh);
		const byPolicy = Check.make({
			...base,
			codes: ["broken-links"],
			kind: "opaque",
			refresh: { reads: {}, check: () => Check.reuse("offline") },
		});
		assert.isDefined(byPolicy.refresh);
	});

	it("a document-scope check may read a bundle-scope fact; a set-scope check may read a bundle-scope fact; a bundle- or set-scope check may not read a document-scope fact", () => {
		const document = Check.make({
			...base,
			codes: ["broken-links"],
			kind: "memoized",
			reads: { document: Facts.Document, targets: Facts.LinkTargets },
		});
		assert.strictEqual(document.scope, "document");
		assert.throws(
			() =>
				Check.make({
					...base,
					scope: "bundle",
					codes: ["broken-links"],
					kind: "memoized",
					reads: { document: Facts.Document },
				}),
			/document/,
		);
		const set = Check.make({
			...base,
			scope: "set",
			codes: ["broken-links"],
			kind: "memoized",
			reads: { bundle: Facts.Bundle },
		});
		assert.strictEqual(set.scope, "set");
		assert.throws(
			() =>
				Check.make({
					...base,
					scope: "set",
					codes: ["broken-links"],
					kind: "memoized",
					reads: { document: Facts.Document },
				}),
			/document/,
		);
	});

	it("types a run's values from its reads", () => {
		const made = Check.make({
			...base,
			codes: ["broken-links"],
			kind: "memoized",
			reads: { document: Facts.Document, targets: Facts.LinkTargets },
			run: ({ values }) => Effect.succeed(values.document.file === "" || values.targets.rootFallback ? [] : []),
		});
		const registry: ReadonlyArray<AnyCheck> = [made];
		assert.strictEqual(registry.length, 1);
		const typed: CheckType<
			{ readonly document: typeof Facts.Document; readonly targets: typeof Facts.LinkTargets },
			never
		> = made;
		assert.strictEqual(typed.id, "x");
	});
});

describe("Check.refresh and Check.reuse", () => {
	it("build the two refresh answers", () => {
		assert.deepStrictEqual(Check.refresh("ttl elapsed"), { _tag: "Refresh", reason: "ttl elapsed" });
		assert.deepStrictEqual(Check.reuse("offline"), { _tag: "Reuse", reason: "offline" });
	});
});

describe("Facts", () => {
	it("names the three core keys with their scopes", () => {
		assert.deepStrictEqual(
			[Facts.Document, Facts.LinkTargets, Facts.Bundle].map((key) => [key._tag, key.name, key.scope]),
			[
				["FactKey", "Document", "document"],
				["FactKey", "LinkTargets", "bundle"],
				["FactKey", "Bundle", "bundle"],
			],
		);
	});

	it("keeps now a DateTime.Utc in a check's input", () => {
		const input: CheckInput<CheckReads> = {
			root: "/r",
			file: undefined,
			values: {},
			now: DateTime.makeUnsafe("2026-12-10T00:00:00Z"),
		};
		assert.strictEqual(input.root, "/r");
	});
});
