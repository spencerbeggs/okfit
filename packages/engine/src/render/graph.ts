import type { GraphLink, GraphNode, GraphNodeKind } from "@okfit/core";
import { Schema } from "effect";
import type { ConceptRef, SetGraph } from "../graph/runSet.js";
import { ENGINE_VERSION } from "../version.js";
import type { Distribution } from "./distribution.js";
import { DistributionField } from "./distribution.js";
import { JsonBundle, JsonConfigSource, SetDiagnosticsField, copyConfigSources } from "./json.js";

/** One entry of the `nodes` array. @public */
export const GraphNodeEnvelope = Schema.Struct({
	id: Schema.String,
	kind: Schema.Literals(["concept", "file", "missing"]),
	/** The bundle the node is in; present on every node of a run over a bundle set. */
	bundle: Schema.optionalKey(Schema.String),
});
/** @public */
export type GraphNodeEnvelope = typeof GraphNodeEnvelope.Type;

/** One entry of the `edges` array; `field` is omitted, never `null` (exactOptionalPropertyTypes). @public */
export const GraphEdgeEnvelope = Schema.Struct({
	from: Schema.String,
	to: Schema.String,
	source: Schema.Literals(["body", "frontmatter"]),
	field: Schema.optionalKey(Schema.String),
	raw: Schema.String,
	/** The bundle both ends are in; present on every edge of a run over a bundle set. */
	bundle: Schema.optionalKey(Schema.String),
});
/** @public */
export type GraphEdgeEnvelope = typeof GraphEdgeEnvelope.Type;

/**
 * An edge between two bundles: a `reference` (`kit:decisions/x.md`) that resolved to a concept, or a `sibling` relative
 * link that leaves its bundle and lands on a concept of another. Both ends are a bundle plus a concept id.
 *
 * @public
 */
export const GraphCrossEdgeEnvelope = Schema.Struct({
	from: Schema.Struct({ bundle: Schema.String, id: Schema.String }),
	to: Schema.Struct({ bundle: Schema.String, id: Schema.String }),
	via: Schema.Literals(["link", "reference", "sibling"]),
});
/** @public */
export type GraphCrossEdgeEnvelope = typeof GraphCrossEdgeEnvelope.Type;

/** @public */
export const GraphSummary = Schema.Struct({
	nodes: Schema.Number,
	edges: Schema.Number,
});
/** @public */
export type GraphSummary = typeof GraphSummary.Type;

/**
 * `okfit graph --format json`'s envelope, schema 1, snake_case — the same
 * convention as `render/json.ts`'s `JsonEnvelope`. Built from
 * `LinkGraph.nodes`/`LinkGraph.edges` (D-26).
 *
 * @public
 */
export const GraphEnvelope = Schema.Struct({
	schema: Schema.Literal(1),
	/** The findings of the set itself, when it has some (see `SetDiagnosticsField`). */
	diagnostics: SetDiagnosticsField,
	okfit_version: Schema.String,
	engine_version: Schema.String,
	producer: Schema.String,
	distribution: DistributionField,
	okf_version: Schema.NullOr(Schema.String),
	root: Schema.String,
	profile: Schema.NullOr(Schema.String),
	summary: GraphSummary,
	nodes: Schema.Array(GraphNodeEnvelope),
	edges: Schema.Array(GraphEdgeEnvelope),
	/** Edges between bundles. Present only for a run over a bundle set. */
	cross_edges: Schema.optionalKey(Schema.Array(GraphCrossEdgeEnvelope)),
	/** Every bundle of the run. Present only for a run over a bundle set. */
	bundles: Schema.optionalKey(Schema.Array(JsonBundle)),
	/** The config files that were loaded. Present only for a run over a bundle set. */
	config_sources: Schema.optionalKey(Schema.Array(JsonConfigSource)),
});
/** @public */
export type GraphEnvelope = typeof GraphEnvelope.Type;

const toNode = (node: GraphNode): GraphNodeEnvelope => ({ id: node.id, kind: node.kind as GraphNodeKind });

const toEdge = (edge: GraphLink): GraphEdgeEnvelope => ({
	from: edge.from,
	to: edge.to,
	source: edge.data.source,
	// exactOptionalPropertyTypes: omit the key rather than set it to undefined (CORE/internal/lintRules.ts:40).
	...(edge.data.field === undefined ? {} : { field: edge.data.field }),
	raw: edge.data.raw,
});

/**
 * Build the envelope from a loaded `LinkGraph`'s own `nodes`/`edges`
 * arrays.
 *
 * @public
 */
export const graphEnvelope = (input: {
	readonly okfitVersion: string;
	readonly producer: string;
	readonly okfVersion: string | null;
	readonly root: string;
	readonly profile: string | null;
	readonly nodes: ReadonlyArray<GraphNode>;
	readonly edges: ReadonlyArray<GraphLink>;
	readonly distribution?: Distribution;
}): GraphEnvelope => ({
	schema: 1,
	okfit_version: input.okfitVersion,
	engine_version: ENGINE_VERSION,
	producer: input.producer,
	distribution: input.distribution ?? null,
	okf_version: input.okfVersion,
	root: input.root,
	profile: input.profile,
	summary: { nodes: input.nodes.length, edges: input.edges.length },
	nodes: input.nodes.map(toNode),
	edges: input.edges.map(toEdge),
});

const ref = (concept: ConceptRef): ConceptRef => ({ bundle: concept.bundle, id: concept.id });

/**
 * Build the envelope of a run over a bundle set from its {@link SetGraph}: each bundle's own nodes and edges, each
 * stamped with its bundle (the same id in two bundles is two nodes), then the edges that cross bundles.
 *
 * @public
 */
export const graphSetEnvelope = (input: {
	readonly okfitVersion: string;
	readonly producer: string;
	/** `null` for a set of several bundles, as `json` does. */
	readonly okfVersion: string | null;
	readonly root: string;
	readonly profile: string | null;
	readonly graph: SetGraph;
	readonly bundles: ReadonlyArray<JsonBundle>;
	readonly configSources: ReadonlyArray<JsonConfigSource>;
	readonly distribution?: Distribution;
}): GraphEnvelope => {
	const nodes: Array<GraphNodeEnvelope> = [];
	const edges: Array<GraphEdgeEnvelope> = [];
	for (const [bundle, graph] of input.graph.graphs) {
		for (const node of graph.nodes) nodes.push({ ...toNode(node), bundle });
		for (const edge of graph.edges) edges.push({ ...toEdge(edge), bundle });
	}
	return {
		schema: 1,
		okfit_version: input.okfitVersion,
		engine_version: ENGINE_VERSION,
		producer: input.producer,
		distribution: input.distribution ?? null,
		okf_version: input.okfVersion,
		root: input.root,
		profile: input.profile,
		summary: { nodes: nodes.length, edges: edges.length },
		nodes,
		edges,
		cross_edges: input.graph.cross.map((edge) => ({ from: ref(edge.from), to: ref(edge.to), via: edge.via })),
		bundles: input.bundles,
		config_sources: copyConfigSources(input.configSources),
	};
};
