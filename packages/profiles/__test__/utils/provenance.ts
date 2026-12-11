import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { Git } from "@effected/git";
import { MarkdownDocument } from "@effected/markdown";
import type { Generated, Integrity, ParsedFile } from "@okfit/core";
import { Concept, ConceptId, LoadedBundle, LoadedConcept } from "@okfit/core";
import { DateTime, FileSystem, Layer, Option, Path, Result } from "effect";
import type { Digest } from "effect/crypto";
import { GitHistory } from "../../src/GitHistory.js";
import { ROOT } from "./derivation.js";

const emptyDocument = Result.getOrThrow(MarkdownDocument.parseResult(""));

/** A concept at `path` (default the F4 fixture's path) with the given provenance fields and source text. */
export const conceptAt = (
	path: string,
	options: { readonly generated?: Generated; readonly source?: string; readonly integrity?: Integrity } = {},
): LoadedConcept =>
	LoadedConcept.make({
		id: Option.getOrThrow(ConceptId.normalize(path)),
		path,
		frontmatter: Concept.make({
			type: "Module",
			extensions: {},
			raw: {},
			...(options.generated === undefined ? {} : { generated: options.generated }),
			...(options.integrity === undefined ? {} : { integrity: options.integrity }),
		}),
		document:
			options.source === undefined ? emptyDocument : Result.getOrThrow(MarkdownDocument.parseResult(options.source)),
		computationBody: Option.none(),
	});

/** A bundle at {@link ROOT} of `concepts`. */
export const bundleOfConcepts = (...concepts: ReadonlyArray<LoadedConcept>): LoadedBundle =>
	LoadedBundle.make({
		root: ROOT,
		files: concepts.map(({ path }) => path),
		directories: [""],
		concepts: new Map(concepts.map((concept) => [concept.id, concept])),
		indexes: new Map(),
		logs: new Map(),
		diagnostics: [],
	});

/** What the engine hands a check for one document: its parse, with the concept as the loader made it. */
export const parsedOf = (concept: LoadedConcept): ParsedFile => ({ file: concept.path, diagnostics: [], concept });

/** The clock a check's input carries. */
export const NOW = DateTime.makeUnsafe("2026-10-01T00:00:00Z");

/** A bundle outside git: `Git` fails every repository question, and nothing else is reachable. */
export const outsideGit: Layer.Layer<Git | GitHistory | FileSystem.FileSystem | Path.Path | Digest.Digest> =
	Layer.mergeAll(
		Git.layerNotARepository(),
		GitHistory.layerTest({}),
		FileSystem.layerNoop({}),
		Path.layer,
		NodeCrypto.layerDigest,
	);

/** Every member of Git, GitHistory and FileSystem dies on a call: a scenario that provides this touches none of them. */
export const noGit: Layer.Layer<Git | GitHistory | FileSystem.FileSystem | Path.Path | Digest.Digest> = Layer.mergeAll(
	Git.layerTest({}),
	GitHistory.layerTest({}),
	FileSystem.layerNoop({}),
	Path.layer,
	NodeCrypto.layerDigest,
);
