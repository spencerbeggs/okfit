import { GitRemote } from "@effected/git";
import { Option } from "effect";

const WHITESPACE = /\s/;

// The kit's `strict` takes ONE trailing `/` on a URL or scp address and refuses it on a scheme-less path, where it is a
// further path segment as git reads it. okfit has always accepted any run of them, so a run is collapsed to one before
// the kit decides, and a scheme-less `host/owner/name/` (the one form the kit still refuses) is read again without it.
// The `owner/name/` shorthand keeps its refusal. An index scan, not `/\/{2,}$/`: the address is untrusted and a
// backtracking pattern is quadratic on a long run of slashes that does not end the string.
const collapseTrailingSlashes = (value: string): string => {
	let end = value.length;
	while (end > 1 && value.charCodeAt(end - 1) === 47 && value.charCodeAt(end - 2) === 47) end--;
	return end === value.length ? value : value.slice(0, end);
};

const identityOf = (text: string): Option.Option<string> =>
	Option.map(
		GitRemote.parseIdentity(text, { defaultHost: "github.com", foldCase: "always", minSegments: 2, strict: true }),
		String,
	);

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
 * carrying whitespace, `?` or `#` does not normalise, and a run of trailing slashes is collapsed to one before the kit
 * reads it (`strict` takes one on a URL or scp address; a scheme-less `host/owner/name/` is read again without it, and the shorthand `owner/name/` has no identity). Under `strict` an empty, bare `.git` or doubled-`.git` name has no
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
		const text = collapseTrailingSlashes(value);
		const found = identityOf(text);
		if (Option.isSome(found) || !text.endsWith("/")) return found;
		const bare = text.slice(0, -1);
		return bare.split("/").length > 2 ? identityOf(bare) : found;
	};

	/** True when both values normalize and the identities match. */
	static readonly equals = (a: string, b: string): boolean => {
		const left = RepoIdentity.normalize(a);
		const right = RepoIdentity.normalize(b);
		return Option.isSome(left) && Option.isSome(right) && left.value === right.value;
	};
}
