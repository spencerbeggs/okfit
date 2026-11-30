import { Option } from "effect";

/**
 * Whether git reads a `.gitmodules` URL as relative to the superproject's remote: it starts with `./` or `../`.
 *
 * @internal
 */
export const isRelativeUrl = (url: string): boolean => url.startsWith("./") || url.startsWith("../");

/**
 * Resolves a relative submodule URL the way `git submodule` does: against the URL the superproject's default remote was
 * written with. Each `../` drops the last component of the base, `./` keeps it, and what is left is appended with a `/`
 * (after the `:` of an scp-form base that has no component left). A URL that is not relative is returned as it is.
 *
 * @remarks
 * The base is a URL (`https://h/o/super.git`, `file:///x/super.git`), an scp address (`git@h:o/super.git`) or a path (the
 * superproject's work tree when it has no remote). A `../` that would climb above the host or the root of the path
 * names nothing: `None`. Nothing is read from disk and nothing is run. git itself only does this at `submodule init`,
 * which writes the answer into the superproject's config: asking before that would mean changing the superproject.
 *
 * @internal
 */
export const resolveRelativeUrl = (base: string, relative: string): Option.Option<string> => {
	if (!isRelativeUrl(relative)) return Option.some(relative);
	const trimmed = base.replace(/\/+$/, "");
	const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*)(\/.*)?$/.exec(trimmed);
	const scp = scheme === null ? /^([^/:]*:)(.*)$/.exec(trimmed) : null;
	const prefix = scheme !== null ? scheme[1] : scp !== null ? scp[1] : "";
	const rest = scheme !== null ? (scheme[2] ?? "") : scp !== null ? scp[2] : trimmed;
	const absolute = rest.startsWith("/");
	const segments = rest.split("/").filter((segment) => segment !== "");
	let remaining = relative;
	for (;;) {
		if (remaining.startsWith("../")) {
			if (segments.pop() === undefined) return Option.none();
			remaining = remaining.slice(3);
		} else if (remaining.startsWith("./")) {
			remaining = remaining.slice(2);
		} else break;
	}
	// git strips one trailing `/` from what it resolves (`../x/` names `.../o/x`).
	const joined = [...segments, remaining.replace(/\/$/, "")].join("/");
	return Option.some(`${prefix}${absolute || scheme !== null ? "/" : ""}${joined}`);
};
