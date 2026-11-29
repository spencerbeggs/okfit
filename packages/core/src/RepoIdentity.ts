import { GitRemote } from "@effected/git";
import { Option } from "effect";

const WHITESPACE = /\s/;

// Canonicalises the path half: drops trailing slashes then a `.git` suffix, and requires at least `owner/name` with no
// empty, `.` or `..` segment.
const fromParts = (host: string, path: string): Option.Option<string> => {
	// An index scan, not `/\/+$/`: the address is untrusted and a backtracking pattern is quadratic on a long run of
	// slashes that does not end the string.
	let end = path.length;
	while (end > 0 && path.charCodeAt(end - 1) === 47) end--;
	const trimmed = path.slice(0, end);
	const segments = (trimmed.toLowerCase().endsWith(".git") ? trimmed.slice(0, -4) : trimmed).split("/");
	if (host === "" || segments.length < 2 || segments.some((s) => s === "" || s === "." || s === "..")) {
		return Option.none();
	}
	return Option.some(`${host}/${segments.join("/")}`.toLowerCase());
};

// A scheme-less, `@`-less path is either the GitHub shorthand `owner/name` (two segments) or an identity that is
// already canonical, `host/owner/name...` (three or more segments, the first a host: it holds a `.` or is a bracketed
// IPv6 literal), which normalises to itself so `normalize` is idempotent.
const fromPathForm = (path: string): Option.Option<string> => {
	const segments = path.split("/");
	if (segments.length === 2) return fromParts("github.com", path);
	const [host = "", ...rest] = segments;
	const hostLike = host !== "." && host !== ".." && (host.includes(".") || /^\[.+\]$/.test(host));
	return segments.length >= 3 && hostLike && !host.includes("@") ? fromParts(host, rest.join("/")) : Option.none();
};

const withoutLeadingSlash = (path: string): string => (path.startsWith("/") ? path.slice(1) : path);

/**
 * Canonical repository identity: `host/owner/name`, lower-case, with no `.git` suffix and no trailing slash.
 * Accepts `owner/name` shorthand (GitHub), URL remotes (user, port and `[::1]` hosts allowed), and scp-like
 * `git@host:owner/name` remotes. Pure string work with no `node:` imports. @public
 *
 * @remarks
 * Classification of the address is `GitRemote.parse` from `@effected/git` (URL, scp or path form, as git reads it, so
 * an IPv6 literal and the scp-versus-path ambiguity are decided there); only the canonicalisation to
 * `host/owner/name` is local. A value carrying whitespace, `?` or `#`, a `.` or `..` segment, or fewer than two path
 * segments after the host does not normalise.
 */
export class RepoIdentity {
	private constructor() {}

	/** The canonical identity of a repository reference, or `None` when it does not normalise. */
	static readonly normalize = (value: string): Option.Option<string> => {
		if (value === "" || WHITESPACE.test(value) || value.includes("?") || value.includes("#")) {
			return Option.none();
		}
		// `[::1]/a/b` is the canonical spelling of an IPv6 host; git's own rules would read its first `:` as scp.
		if (/^\[[^\]@/]+\]\//.test(value)) return fromPathForm(value);
		return Option.flatMap(GitRemote.parse(value), (form) => {
			switch (form._tag) {
				case "GitRemoteUrl":
				case "GitRemoteScp":
					return fromParts(form.host, withoutLeadingSlash(form.path));
				case "GitRemotePath":
					return fromPathForm(form.path);
				default:
					return Option.none();
			}
		});
	};

	/** True when both values normalize and the identities match. */
	static readonly equals = (a: string, b: string): boolean => {
		const left = RepoIdentity.normalize(a);
		const right = RepoIdentity.normalize(b);
		return Option.isSome(left) && Option.isSome(right) && left.value === right.value;
	};
}
