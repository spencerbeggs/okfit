import { assert, describe, it } from "@effect/vitest";
import * as FactGraph from "../../src/facts/FactGraph.js";
import { failed, failureUsageReason, ok } from "../utils/factGraph.js";

describe("FactGraph fact revisions", () => {
	it("fact revision starts at 0 and is 1 after the first get", () => {
		const g = FactGraph.make();
		const a = g.source("a", 1);
		const parity = g.fact("parity", (read) => read(a) % 2);
		assert.strictEqual(g.revision(parity), 0);
		ok(g.get(parity));
		assert.strictEqual(g.revision(parity), 1);
		// A second read of a memoized fact computes nothing.
		ok(g.get(parity));
		assert.strictEqual(g.revision(parity), 1);
		g.dispose();
	});

	it("a recompute that yields an equal value leaves the revision", () => {
		const g = FactGraph.make();
		const a = g.source("a", 1);
		const parity = g.fact("parity", (read) => read(a) % 2);
		ok(g.get(parity));
		g.takeLog();
		const result = g.commit([FactGraph.set(a, 3)]);
		assert.deepStrictEqual(result.recomputed, [{ name: "parity", key: undefined }]);
		assert.strictEqual(g.revision(parity), 1);
		assert.strictEqual(ok(g.get(parity)), 1);
		g.dispose();
	});

	it("a recompute that yields a different value moves it by one", () => {
		const g = FactGraph.make();
		const a = g.source("a", 1);
		const parity = g.fact("parity", (read) => read(a) % 2);
		ok(g.get(parity));
		g.commit([FactGraph.set(a, 2)]);
		assert.strictEqual(g.revision(parity), 2);
		g.commit([FactGraph.set(a, 3)]);
		assert.strictEqual(g.revision(parity), 3);
		g.dispose();
	});

	it("honours the fact's own equality", () => {
		const g = FactGraph.make();
		const a = g.source("a", 1);
		const words = g.fact("words", (read) => ({ count: read(a) }), { equals: (x, y) => x.count === y.count });
		ok(g.get(words));
		g.commit([FactGraph.set(a, 1)]);
		assert.strictEqual(g.revision(words), 1);
		g.commit([FactGraph.set(a, 2)]);
		assert.strictEqual(g.revision(words), 2);
		g.dispose();
	});

	it("a failing compute after a success moves it; the same failure again does not", () => {
		const g = FactGraph.make();
		const a = g.source("a", 1);
		const gate = g.source("gate", 0);
		const bad = g.fact("bad", (read) => {
			if (read(a) > 1) throw new Error("boom");
			return read(a);
		});
		// Reads `gate` first, then `bad`: a change to `gate` recomputes it and it fails with the root failure it got.
		const dependent = g.fact("dependent", (read) => {
			read(gate);
			return read(bad);
		});
		ok(g.get(dependent));
		assert.strictEqual(g.revision(bad), 1);
		assert.strictEqual(g.revision(dependent), 1);

		g.commit([FactGraph.set(a, 2)]);
		failed(g.get(dependent));
		assert.strictEqual(g.revision(bad), 2);
		assert.strictEqual(g.revision(dependent), 2);

		// `bad` keeps its failure, so `dependent` recomputes into the very same failure object: no move.
		g.takeLog();
		const result = g.commit([FactGraph.set(gate, 1)]);
		assert.deepStrictEqual(result.recomputed, [{ name: "dependent", key: undefined }]);
		assert.strictEqual(g.revision(bad), 2);
		assert.strictEqual(g.revision(dependent), 2);
		g.dispose();
	});

	it("revision of a fact is refused inside a compute", () => {
		const g = FactGraph.make();
		const a = g.source("a", 1);
		const parity = g.fact("parity", (read) => read(a) % 2);
		// The refusal is thrown into the compute, and a usage error fails the fact even when its code catches it.
		const peek = g.fact("peek", () => g.revision(parity));
		assert.strictEqual(failureUsageReason(failed(g.get(peek))), "get-inside-compute");
		g.dispose();
	});
});
