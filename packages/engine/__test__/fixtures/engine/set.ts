import { OWN, note } from "../folderValidate.js";

/**
 * The project file of {@link PARITY_SET_TREE}: an own bundle `okf` and a `kind = "path"` checkout `cc` that declares
 * four bundles: `aa` and `bb` are good, `bad` has a config that is not TOML (it is `invalid`), and `ghost` has no
 * directory (it is `not-mounted`).
 */
export const PARITY_SET_PROJECT =
	'[bundle]\npath = "okf"\nprofile = "none"\n\n[checkouts.cc]\nrepo = "o/n"\npath = "cc"\nkind = "path"\nbundles = ["aa", "bb", "bad", "ghost"]\n';

/** The git-ignored local file of {@link PARITY_SET_TREE}: it declares a bundle, `extra`, the project file does not. */
export const PARITY_SET_LOCAL = '[bundles.extra]\npath = "extra"\n';

/**
 * A set of every kind of entry: an own bundle with a broken link, a checkout whose `aa` references a concept of `bb`
 * (one that is there, one that is not), an `invalid` and a `not-mounted` bundle, and `extra`, declared by the local
 * file. Without the local file the tree is the project's own.
 */
export const PARITY_SET_FILES: Readonly<Record<string, string>> = {
	"okfit.toml": PARITY_SET_PROJECT,
	"okf/index.md": '---\nokf_version: "0.3"\n---\n\n# Index\n',
	"okf/idea.md": note("", "See [gone](missing.md)."),
	"cc/aa/okfit.toml": OWN('\n[references.bb]\nrepo = "o/n"\npath = "bb"\n'),
	"cc/aa/index.md": "# Index\n",
	"cc/aa/idea.md": note("resource: bb:ideas/x.md\nsources:\n  - resource: bb:ideas/gone.md\n"),
	"cc/bb/okfit.toml": OWN(),
	"cc/bb/index.md": "# Index\n",
	"cc/bb/ideas/x.md": note(),
	"cc/bad/okfit.toml": "[lint\n",
	"cc/bad/index.md": "# Index\n",
	"extra/okfit.toml": OWN(),
	"extra/index.md": "# Index\n",
	"extra/idea.md": note(),
};

/** The local file, as a tree to write beside {@link PARITY_SET_FILES}. */
export const PARITY_SET_LOCAL_FILE: Readonly<Record<string, string>> = { "okfit.local.toml": PARITY_SET_LOCAL };
