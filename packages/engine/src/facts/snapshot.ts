import { Graph } from "effect";
import type { AtomRegistry } from "effect/reactivity";

/**
 * One node of a fact graph's snapshot: a source or a fact that is live in the graph.
 *
 * @internal
 */
export interface SnapshotNode {
	readonly kind: "source" | "fact";
	readonly name: string;
	/** The family key of a fact that belongs to a family; `undefined` for a source and a plain fact. */
	readonly key: string | undefined;
	/** A source's revision, or a fact's: `0` before the fact first computes (it is in the snapshot once it has). */
	readonly revision: number;
}

/**
 * Builds the dependency graph of the nodes a registry holds: an edge runs from what is read to the fact that reads it.
 * A registry node the lookup does not know, and any edge to one, is left out.
 *
 * @internal
 */
export const buildSnapshot = (
	nodes: Iterable<AtomRegistry.Node<unknown>>,
	lookup: (atom: object) => SnapshotNode | undefined,
): Graph.DirectedGraph<SnapshotNode, "feeds"> =>
	Graph.directed<SnapshotNode, "feeds">((mutable) => {
		const indices = new Map<object, Graph.NodeIndex>();
		const known: Array<{ readonly from: Graph.NodeIndex; readonly node: AtomRegistry.Node<unknown> }> = [];
		for (const node of nodes) {
			const data = lookup(node.atom);
			if (data === undefined) continue;
			const from = Graph.addNode(mutable, data);
			indices.set(node.atom, from);
			known.push({ from, node });
		}
		for (const { from, node } of known) {
			for (const child of node.children) {
				const to = indices.get(child.atom);
				if (to !== undefined) Graph.addEdge(mutable, from, to, "feeds");
			}
		}
	});
