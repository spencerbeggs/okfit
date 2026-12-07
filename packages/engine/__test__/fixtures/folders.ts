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

/** The checkout root config of {@link STAGED_TREE}: it discovers only `patterns`. */
export const ROOT_PATTERNS = '[bundle_set]\ndiscover = ["patterns/okfit.toml"]\n';

/** The checkout root config that also discovers `kit`: a bundle named like {@link stagedProject}'s own bundle. */
export const ROOT_ALL = '[bundle_set]\ndiscover = ["*/okfit.toml"]\n';

/** The project file of {@link STAGED_TREE}: its own bundle `<name>` and one checkout, which is another repository's content. */
export const stagedProject = (name: string): string =>
	`[bundle]\npath = "okf"\nname = "${name}"\n\n[checkouts.shared]\nrepo = "savvy-web/okf-sandbox"\npath = "bundles/shared"\n`;

/**
 * A project whose own bundle is `kit` beside a path checkout holding two directories, `kit` and `patterns`, that
 * the checkout's root config discovers. The root config as written finds only `patterns`; {@link ROOT_ALL} also finds a
 * bundle named `kit`, and the project's own `kit` then makes a set that cannot exist.
 */
export const STAGED_TREE: Readonly<Record<string, string>> = {
	"okfit.toml": stagedProject("kit"),
	"okf/index.md": "# Own\n",
	"bundles/shared/okfit.toml": ROOT_PATTERNS,
	"bundles/shared/kit/okfit.toml": OWN,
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

/** A project of its own bundle and two more, each governed by an `okfit.toml` that is the consumer's own (no checkout). */
export const TWO_BUNDLES_TREE: Readonly<Record<string, string>> = {
	"okfit.toml": '[bundle]\npath = "okf"\nname = "own"\n\n[bundles.alpha]\npath = "alpha"\n\n[bundles.beta]\npath = "beta"\n',
	"okf/index.md": "# Own\n",
	"alpha/okfit.toml": OWN,
	"alpha/index.md": "# Alpha\n",
	"beta/okfit.toml": OWN,
	"beta/index.md": "# Beta\n",
};
