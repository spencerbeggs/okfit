import { note } from "../folderValidate.js";

/** The project file of {@link SINGLE_TREE}: one own bundle at `okf/`, no profile, `Note` concepts that require an `owner`. */
export const SINGLE_PROJECT =
	'[bundle]\npath = "okf"\nprofile = "none"\n\n[types.Note]\nrequired = ["owner"]\n\n[lint]\nbroken_links = "error"\n';

/** A clean concept: it declares its `owner`. */
export const CLEAN_NOTE = note("owner: team-a\n", "A clean idea.");

/**
 * A project with one bundle of four concepts: one clean, one whose body links to a file that is not there
 * (`broken-links`), one that leaves out the `owner` key its type requires (`required-key-missing`), and one whose
 * frontmatter is never closed (a conformance error, so the report's exit code is 2).
 */
export const SINGLE_TREE: Readonly<Record<string, string>> = {
	"okfit.toml": SINGLE_PROJECT,
	"okf/index.md": '---\nokf_version: "0.3"\n---\n\n# Index\n',
	"okf/clean.md": CLEAN_NOTE,
	"okf/broken.md": note("owner: team-a\n", "See [gone](missing.md)."),
	"okf/lacking.md": note("", "No owner."),
	"okf/unclosed.md": "---\ntype: Note\ntitle: Unclosed\n\n# Unclosed\n",
};

/** {@link SINGLE_TREE} with its three defects mended: a report with no finding. */
export const CLEAN_TREE: Readonly<Record<string, string>> = {
	...SINGLE_TREE,
	"okf/broken.md": note("owner: team-a\n", "A mended idea."),
	"okf/lacking.md": note("owner: team-b\n", "An owner."),
	"okf/unclosed.md": note("owner: team-c\n", "Closed."),
};
