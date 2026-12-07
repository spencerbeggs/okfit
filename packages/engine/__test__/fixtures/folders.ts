/** A bundle's own `okfit.toml`: governs the directory it sits in, with no profile so no step reaches git history. */
export const OWN = '[bundle]\npath = "."\nprofile = "none"\n';

/** A config file that is not TOML. */
export const BROKEN = "this = is = not toml\n";

/** The project file of {@link PROJECT_TREE}: one checkout whose root config discovers its bundles. */
export const PROJECT = `[checkouts.shared]
repo = "savvy-web/okf-sandbox"
path = "bundles/shared"

[lint]
broken_links = "error"
`;

/** The git-ignored local override of {@link PROJECT_TREE}: it adds a key the project file does not have. */
export const LOCAL = '[lint]\nmissing_index = "error"\n';

/** A project with a local override and one checkout of two bundles, `kit` and `patterns`. */
export const PROJECT_TREE: Readonly<Record<string, string>> = {
	"okfit.toml": PROJECT,
	"okfit.local.toml": LOCAL,
	"bundles/shared/okfit.toml": '[bundle_set]\ndiscover = ["*/okfit.toml"]\n',
	"bundles/shared/kit/okfit.toml": '[bundle]\npath = "."\nprofile = "none"\n',
	"bundles/shared/kit/index.md": "# Kit\n",
	"bundles/shared/patterns/okfit.toml": OWN,
	"bundles/shared/patterns/index.md": "# Patterns\n",
};

/** Two bundles that one project declares under one name: the set they describe cannot exist. */
export const COLLIDING = '[bundle]\npath = "okf"\nname = "dup"\n\n[bundles.dup]\npath = "other"\n';

/** The tree the colliding project needs besides its project file. */
export const COLLIDING_TREE: Readonly<Record<string, string>> = {
	"okf/index.md": "# Okf\n",
	"other/okfit.toml": OWN,
	"other/index.md": "# Other\n",
};
