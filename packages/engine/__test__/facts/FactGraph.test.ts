import { assert, describe, it } from "@effect/vitest";
import { FactGraphUsageError } from "../../src/facts/errors.js";
import * as FactGraph from "../../src/facts/FactGraph.js";
import { ok } from "../utils/factGraph.js";

const macrotask = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const usageReason = (run: () => unknown): string => {
	try {
		run();
	} catch (error) {
		if (error instanceof FactGraphUsageError) return error.reason;
		throw error;
	}
	return assert.fail("expected a FactGraphUsageError");
};

describe("FactGraph", () => {
	it("a fact recomputes when a source it read changes, and the commit says so", () => {
		const g = FactGraph.make();
		const s = g.source("s", 1);
		const f = g.fact("f", (read) => read(s) * 2);
		assert.strictEqual(ok(g.get(f)), 2);
		assert.deepStrictEqual(g.takeLog(), [{ name: "f", key: undefined }]);
		const result = g.commit([FactGraph.set(s, 5)]);
		assert.deepStrictEqual(result, { changed: ["s"], recomputed: [{ name: "f", key: undefined }] });
		assert.strictEqual(ok(g.get(f)), 10);
		assert.strictEqual(g.revision(s), 1);
		assert.deepStrictEqual(g.takeLog(), []);
	});

	it("an equal value does not move the source or rerun anything", () => {
		const g = FactGraph.make();
		const s = g.source("s", { a: 1 });
		const f = g.fact("f", (read) => read(s).a);
		assert.strictEqual(ok(g.get(f)), 1);
		g.takeLog();
		const result = g.commit([FactGraph.set(s, { a: 1 })]);
		assert.deepStrictEqual(result, { changed: [], recomputed: [] });
		assert.strictEqual(g.revision(s), 0);
	});

	it("early cutoff: a recomputed fact that equals its old value does not rerun its dependents", () => {
		const g = FactGraph.make();
		const s = g.source("s", { title: "t", body: "b" });
		const f1 = g.fact("f1", (read) => ({ title: read(s).title }));
		const f2 = g.fact("f2", (read) => read(f1).title.length);
		assert.strictEqual(ok(g.get(f2)), 1);
		g.takeLog();
		const result = g.commit([FactGraph.set(s, { title: "t", body: "changed" })]);
		assert.deepStrictEqual(result.recomputed, [{ name: "f1", key: undefined }]);
		assert.strictEqual(ok(g.get(f2)), 1);
		assert.deepStrictEqual(g.takeLog(), []);
	});

	it("cutoff holds with no subscriber and a single-change commit", () => {
		const g = FactGraph.make();
		const s = g.source("s", { title: "t", body: "b" });
		const f1 = g.fact("f1", (read) => ({ title: read(s).title }));
		const f2 = g.fact("f2", (read) => read(f1).title.length);
		assert.strictEqual(ok(g.get(f2)), 1);
		g.takeLog();
		for (const body of ["one", "two", "three"]) {
			const result = g.commit([FactGraph.set(s, { title: "t", body })]);
			assert.deepStrictEqual(result.recomputed, [{ name: "f1", key: undefined }]);
		}
		assert.strictEqual(ok(g.get(f2)), 1);
		assert.deepStrictEqual(g.takeLog(), []);
	});

	it("a fact's own equality replaces Equal.equals", () => {
		const g = FactGraph.make();
		const s = g.source("s", 1);
		const f1 = g.fact("f1", (read) => ({ value: read(s) }), { equals: () => true });
		const f2 = g.fact("f2", (read) => read(f1).value);
		assert.strictEqual(ok(g.get(f2)), 1);
		g.takeLog();
		const result = g.commit([FactGraph.set(s, 2)]);
		assert.deepStrictEqual(result.recomputed, [{ name: "f1", key: undefined }]);
		assert.strictEqual(ok(g.get(f2)), 1);
		assert.deepStrictEqual(g.takeLog(), []);
	});

	it("a source's own equality decides whether a commit moves it", () => {
		const g = FactGraph.make();
		const s = g.source("s", { id: 1, note: "a" }, { equals: (previous, next) => previous.id === next.id });
		assert.deepStrictEqual(g.commit([FactGraph.set(s, { id: 1, note: "b" })]), { changed: [], recomputed: [] });
		assert.strictEqual(g.revision(s), 0);
		assert.deepStrictEqual(g.commit([FactGraph.set(s, { id: 2, note: "b" })]).changed, ["s"]);
		assert.strictEqual(g.revision(s), 1);
	});

	it("a fact stops depending on what it no longer reads", () => {
		const g = FactGraph.make();
		const flag = g.source("flag", true);
		const a = g.source("a", 1);
		const b = g.source("b", 10);
		const f = g.fact("f", (read) => (read(flag) ? read(a) : read(b)));
		assert.strictEqual(ok(g.get(f)), 1);
		g.takeLog();
		assert.deepStrictEqual(g.commit([FactGraph.set(flag, false)]).recomputed, [{ name: "f", key: undefined }]);
		assert.strictEqual(ok(g.get(f)), 10);
		assert.deepStrictEqual(g.commit([FactGraph.set(a, 2)]).recomputed, []);
		assert.deepStrictEqual(g.commit([FactGraph.set(b, 11)]).recomputed, [{ name: "f", key: undefined }]);
		assert.strictEqual(ok(g.get(f)), 11);
	});

	it("135 changes in one commit recompute a fact that reads them all once", () => {
		const g = FactGraph.make();
		const sources = Array.from({ length: 135 }, (_, index) => g.source(`n${index}`, 0));
		const sum = g.fact("sum", (read) => sources.reduce((total, node) => total + read(node), 0));
		assert.strictEqual(ok(g.get(sum)), 0);
		g.takeLog();
		const result = g.commit(sources.map((node) => FactGraph.set(node, 1)));
		assert.strictEqual(result.recomputed.length, 1);
		assert.strictEqual(result.changed.length, 135);
		assert.strictEqual(ok(g.get(sum)), 135);
	});

	it("a memo survives with no subscriber across a scheduler turn", async () => {
		const g = FactGraph.make();
		const s = g.source("s", 1);
		const f = g.fact("f", (read) => read(s) + 1);
		assert.strictEqual(ok(g.get(f)), 2);
		await macrotask();
		assert.strictEqual(ok(g.get(f)), 2);
		assert.deepStrictEqual(g.takeLog(), [{ name: "f", key: undefined }]);
	});

	it("a source keeps its value across a scheduler turn", async () => {
		const g = FactGraph.make();
		const s = g.source("s", 1);
		g.commit([FactGraph.set(s, 5)]);
		await macrotask();
		assert.strictEqual(g.current(s), 5);
	});

	it("a function value in a source is data, not a read function", () => {
		const g = FactGraph.make();
		const fn = () => 7;
		const s = g.source("s", fn);
		assert.strictEqual(g.current(s), fn);
	});

	it("one source changed twice in one commit: the last value wins and the revision moves once", () => {
		const g = FactGraph.make();
		const s = g.source("s", 1);
		const result = g.commit([FactGraph.set(s, 2), FactGraph.set(s, 3)]);
		assert.strictEqual(g.current(s), 3);
		assert.strictEqual(g.revision(s), 1);
		assert.deepStrictEqual(result.changed, ["s"]);
	});

	it("changed lists sources in the order given", () => {
		const g = FactGraph.make();
		const a = g.source("a", 0);
		const b = g.source("b", 0);
		assert.deepStrictEqual(g.commit([FactGraph.set(b, 1), FactGraph.set(a, 1)]).changed, ["b", "a"]);
	});

	it("an empty commit changes and recomputes nothing", () => {
		assert.deepStrictEqual(FactGraph.make().commit([]), { changed: [], recomputed: [] });
	});

	it("a second node with a name already taken is refused", () => {
		const g = FactGraph.make();
		g.source("x", 1);
		assert.strictEqual(
			usageReason(() => g.fact("x", () => 1)),
			"duplicate-name",
		);
		assert.strictEqual(
			usageReason(() => g.source("x", 2)),
			"duplicate-name",
		);
	});

	it("a node of another graph is refused", () => {
		const other = FactGraph.make();
		const foreign = other.source("s", 1);
		const g = FactGraph.make();
		g.source("s", 1);
		assert.strictEqual(
			usageReason(() => g.current(foreign)),
			"foreign-node",
		);
		assert.strictEqual(
			usageReason(() => g.commit([FactGraph.set(foreign, 2)])),
			"foreign-node",
		);
	});

	it("get inside a compute function and commit inside one are refused", () => {
		const g = FactGraph.make();
		const s = g.source("s", 1);
		const inner = g.fact("inner", (read) => read(s));
		const reader = g.fact("reader", () => g.get(inner));
		assert.strictEqual(
			usageReason(() => g.get(reader)),
			"get-inside-compute",
		);
		const committer = g.fact("committer", () => g.commit([]));
		assert.strictEqual(
			usageReason(() => g.get(committer)),
			"nested-commit",
		);
	});

	it("a fact on one graph cannot commit to or get from another graph", () => {
		const b = FactGraph.make();
		const bSource = b.source("s", 1);
		const bFact = b.fact("f", (read) => read(bSource));
		const a = FactGraph.make();
		const committer = a.fact("committer", () => b.commit([]));
		const getter = a.fact("getter", () => b.get(bFact));
		assert.strictEqual(
			usageReason(() => a.get(committer)),
			"nested-commit",
		);
		assert.strictEqual(
			usageReason(() => a.get(getter)),
			"get-inside-compute",
		);
	});

	it("a compute that throws leaves both graphs usable", () => {
		const a = FactGraph.make();
		const s = a.source("s", 1);
		const boom = a.fact("boom", (read) => {
			if (read(s) === 1) throw new Error("boom");
			return 0;
		});
		assert.throws(() => a.get(boom), "boom");
		const b = FactGraph.make();
		const t = b.source("t", 1);
		const f = b.fact("f", (read) => read(t));
		assert.strictEqual(ok(b.get(f)), 1);
		assert.deepStrictEqual(b.commit([FactGraph.set(t, 2)]).changed, ["t"]);
	});

	it("a disposed graph refuses further use", () => {
		const g = FactGraph.make();
		const s = g.source("s", 1);
		g.dispose();
		assert.strictEqual(
			usageReason(() => g.current(s)),
			"disposed",
		);
		g.dispose();
	});
});
