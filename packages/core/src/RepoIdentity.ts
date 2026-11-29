import { GitRemote } from "@effected/git";
import { Option } from "effect";

const WHITESPACE = /\s/;

// Drops trailing slashes before the kit reads the address (its `strict` refuses a trailing `/`, and okfit's identity has
// always dropped them), except from the shorthand: `owner/name/` is a path of three segments the way git reads it, so
// it has no identity. An index scan, not `/\/+$/`: the address is untrusted and a backtracking pattern is quadratic on a
// long run of slashes that does not end the string.
const dropTrailingSlashes = (value: string): Option.Option<string> => {
	let end = value.length;
	while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
	const text = value.slice(0, end);
	if (end === value.length || text.split("/").length !== 2) return Option.some(text);
	return Option.exists(GitRemote.parse(value), (form) => form._tag === "GitRemotePath")
		? Option.none()
		: Option.some(text);
};

/**
 * Canonical repository identity: `host/owner/name`, lower-case, with no `.git` suffix and no trailing slash.
 * Accepts `owner/name` shorthand (GitHub), URL remotes (user, port and `[::1]` hosts allowed), and scp-like
 * `git@host:owner/name` remotes. Pure string work with no `node:` imports. @public
 *
 * @remarks
 * The address is read by `GitRemote.parseIdentity` from `@effected/git` (URL, scp or path form, as git reads it, so
 * an IPv6 literal and the scp-versus-path ambiguity are decided there) with `defaultHost: "github.com"`,
 * `foldCase: "always"`, `minSegments: 2` and `strict: true`: a scheme-less path is exactly `owner/name` shorthand or
 * `host/owner/name`, and the path needs at least two segments after the host. okfit's own rule is the pre-check: a value
 * carrying whitespace, `?` or `#` does not normalise, and trailing slashes are dropped before the kit reads it (except
 * from the shorthand: `owner/name/` has no identity). Under `strict` an empty, bare `.git` or doubled-`.git` name has no
 * identity either. An owner containing a dot is not shorthand (`my.group/proj`), because the kit reads a first segment
 * holding a dot as a host; it needs its host spelled out, as in `gitlab.com/my.group/proj`.
 */
export class RepoIdentity {
	private constructor() {}

	/** The canonical identity of a repository reference, or `None` when it does not normalise. */
	static readonly normalize = (value: string): Option.Option<string> => {
		if (value === "" || WHITESPACE.test(value) || value.includes("?") || value.includes("#")) {
			return Option.none();
		}
		return Option.flatMap(dropTrailingSlashes(value), (text) =>
			Option.map(
				GitRemote.parseIdentity(text, { defaultHost: "github.com", foldCase: "always", minSegments: 2, strict: true }),
				String,
			),
		);
	};

	/** True when both values normalize and the identities match. */
	static readonly equals = (a: string, b: string): boolean => {
		const left = RepoIdentity.normalize(a);
		const right = RepoIdentity.normalize(b);
		return Option.isSome(left) && Option.isSome(right) && left.value === right.value;
	};
}
