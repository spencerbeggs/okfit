import { Option } from "effect";
import type { BundleRead, LoadedBundle, ParsedFile } from "../../src/Bundle.js";
import { Bundle } from "../../src/Bundle.js";

/** `Bundle.parseFile` over every text entry of a read, keyed by file as `Bundle.assemble` takes it. */
export const parseEntries = (read: BundleRead): Map<string, ParsedFile> => {
	const parsed = new Map<string, ParsedFile>();
	for (const entry of read.entries) {
		if ("text" in entry) parsed.set(entry.file, Bundle.parseFile(entry.file, entry.text));
	}
	return parsed;
};

/**
 * A loaded bundle reduced to plain comparable values: concepts by id (path, frontmatter, computation body, source),
 * the reserved documents by directory, the file list and the diagnostics in order.
 */
export const bundleSnapshot = (bundle: LoadedBundle) => ({
	root: bundle.root,
	files: [...bundle.files],
	directories: [...bundle.directories],
	concepts: [...bundle.concepts].map(([id, concept]) => ({
		id,
		path: concept.path,
		frontmatter: concept.frontmatter,
		computationBody: Option.getOrUndefined(concept.computationBody),
		source: concept.document.source,
	})),
	indexes: [...bundle.indexes].map(([dir, index]) => [dir, index]),
	logs: [...bundle.logs].map(([dir, log]) => [dir, log]),
	diagnostics: [...bundle.diagnostics],
});
