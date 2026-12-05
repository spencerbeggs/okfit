import type { ProjectSeed } from "../../../../engine/__test__/fixtures/bundles.js";

/** A concept: frontmatter with a type, a title and a status, then a body. `extra` is more frontmatter lines. */
export const note = (extra = "", body = "Body.\n"): string =>
	`---\ntype: Note\ntitle: Idea\ndescription: An idea.\nstatus: stable\n${extra}---\n\n# Idea\n\n${body}`;

/** A bundle that is its own project: `[bundle] path = "."`, no profile, so a bare index and notes are a clean bundle. */
export const OWN_CONFIG = '[bundle]\npath = "."\nprofile = "none"\n';

/** The keys the bundle set added to a JSON envelope, wherever they sit at the top level. */
const SET_KEYS = new Set(["bundles", "config_sources", "cross_edges", "by_bundle"]);

/** Removes the set's additive keys, and the `bundle` of a diagnostic, node or edge, wherever they sit. */
export const withoutSetKeys = (value: unknown, parent?: string): unknown => {
	if (Array.isArray(value)) return value.map((item) => withoutSetKeys(item, parent));
	if (typeof value !== "object" || value === null) return value;
	const out: Record<string, unknown> = {};
	for (const [key, inner] of Object.entries(value)) {
		if (SET_KEYS.has(key) && parent === undefined) continue;
		if (key === "bundle" && typeof inner === "string") continue;
		out[key] = withoutSetKeys(inner, key);
	}
	return out;
};

/**
 * The scenario every set test shares, as a project seed:
 *
 * - the project's own bundle `okf`, whose `idea` cites `kit:x.md`;
 * - a checkout `shared` (repository `acme/shared`, read-write) at `bundles/shared`, whose root config discovers the
 *   bundles `kit` and `patterns`;
 * - `private`, a bundle declared only in `okfit.local.toml`.
 *
 * `options.sharedAccess` narrows the checkout (`read` makes `kit` and `patterns` read-only).
 */
export const setProject = (options?: { readonly sharedAccess?: "read" | "read-write" }): ProjectSeed => ({
	"okfit.toml": [
		'repo = "acme/app"',
		"",
		"[bundle]",
		'path = "okf"',
		'profile = "none"',
		"",
		"[references.kit]",
		'repo = "acme/shared"',
		'path = "kit"',
		"",
		"[checkouts.shared]",
		'repo = "acme/shared"',
		'path = "bundles/shared"',
		`access = "${options?.sharedAccess ?? "read-write"}"`,
		'purpose = "Patterns shared across repositories."',
		"",
	].join("\n"),
	"okfit.local.toml": '[bundles.private]\npath = "private"\n',
	"okf/index.md": "# Index\n",
	"okf/idea.md": note("resource: kit:x.md\n"),
	"bundles/shared/okfit.toml": '[bundle_set]\ndiscover = ["*/okfit.toml"]\n',
	"bundles/shared/kit/okfit.toml": OWN_CONFIG,
	"bundles/shared/kit/index.md": "# Index\n",
	"bundles/shared/kit/x.md": note(),
	"bundles/shared/patterns/okfit.toml": OWN_CONFIG,
	"bundles/shared/patterns/index.md": "# Index\n",
	"bundles/shared/patterns/a.md": note(),
	"private/okfit.toml": OWN_CONFIG,
	"private/index.md": "# Index\n",
	"private/plan.md": note(),
});

/** `text` as the body of a TOML basic string: every character outside plain ASCII letters and digits as a unicode escape. */
export const tomlEscaped = (text: string): string =>
	[...text]
		.map((char) => {
			const code = char.codePointAt(0) ?? 0;
			return /[a-z0-9]/i.test(char)
				? char
				: `${String.fromCharCode(92)}${code > 0xffff ? "U" : "u"}${code.toString(16).padStart(code > 0xffff ? 8 : 4, "0")}`;
		})
		.join("");
