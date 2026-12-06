import { assert } from "@effect/vitest";
import { Graph, Result } from "effect";
import type { FactFailure } from "../../src/facts/errors.js";
import { FactGraphUsageError } from "../../src/facts/errors.js";
import type { SnapshotNode } from "../../src/facts/snapshot.js";

/** Unwraps a fact read that must have succeeded; a failure fails the test with the failure's fact name and cause. */
export const ok = <A>(result: Result.Result<A, FactFailure>): A => {
	if (Result.isFailure(result)) {
		assert.fail(`expected a success, got a failure of ${result.failure.fact}: ${String(result.failure.cause)}`);
	}
	return result.success;
};

/** Unwraps a fact read that must have failed; a success fails the test. */
export const failed = <A>(result: Result.Result<A, FactFailure>): FactFailure => {
	if (Result.isSuccess(result)) {
		assert.fail(`expected a failure, got the success ${String(result.success)}`);
	}
	return result.failure;
};

/** One turn of the event loop, enough for the registry's own scheduler to drop what nothing holds. */
export const macrotask = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** The reason of the `FactGraphUsageError` that `run` throws; any other outcome fails the test. */
export const usageReason = (run: () => unknown): string => {
	try {
		run();
	} catch (error) {
		if (error instanceof FactGraphUsageError) return error.reason;
		throw error;
	}
	return assert.fail("expected a FactGraphUsageError");
};

/** The reason of the `FactGraphUsageError` a fact failed with; any other cause fails the test. */
export const failureUsageReason = (failure: FactFailure): string => {
	if (failure.cause instanceof FactGraphUsageError) return failure.cause.reason;
	return assert.fail(`expected a FactGraphUsageError cause, got ${String(failure.cause)}`);
};

/** The node data of a snapshot, sorted by name then key, so a test never depends on registry iteration order. */
export const snapshotNodes = (graph: Graph.Graph<SnapshotNode, "feeds">): ReadonlyArray<SnapshotNode> =>
	Array.from(Graph.values(Graph.nodes(graph))).sort(
		(a, b) => a.name.localeCompare(b.name) || (a.key ?? "").localeCompare(b.key ?? ""),
	);

/** The label of a snapshot node in a test: its name, and its key in brackets when it has one. */
export const snapshotLabel = (node: SnapshotNode): string =>
	node.key === undefined ? node.name : `${node.name}[${node.key}]`;

/** Each edge of a snapshot as `from -> to` by label, sorted. */
export const snapshotEdges = (graph: Graph.Graph<SnapshotNode, "feeds">): ReadonlyArray<string> => {
	const byIndex = new Map(Graph.entries(Graph.nodes(graph)));
	const label = (index: Graph.NodeIndex): string => {
		const node = byIndex.get(index);
		return node === undefined ? `#${index}` : snapshotLabel(node);
	};
	return Array.from(
		Graph.values(Graph.edges(graph)),
		(edge) => `${label(edge.source)} -> ${label(edge.target)}`,
	).sort();
};
