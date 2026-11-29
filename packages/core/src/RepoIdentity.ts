import type { GitRemoteForm } from "@effected/git";
import { GitRemote } from "@effected/git";
import { Option } from "effect";

const WHITESPACE = /\s/;
const BRACKETED_HOST_PATH = /^\[[^\]@/]+\]\//;

// The text without its trailing slashes. An index scan, not `/\/+$/`: the address is untrusted and a backtracking
// pattern is quadratic on a long run of slashes that does not end the string.
const withoutTrailingSlashes = (value: string): string => {
	let end = value.length;
	while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
	return value.slice(0, end);
};

// A scheme-less, `@`-less address with no scp colon (a bracketed IPv6 host aside) is a plain path: the GitHub shorthand
// `owner/name` (exactly two segments, whatever the first holds) or an identity that is already canonical,
// `host/owner/name...` (three or more segments, the first a host: it holds a `.` or is a bracketed IPv6 literal).
// The kit reads a first segment holding a `.` as a host, so the shorthand is given its host here; `a`, `a/b/c` and
// `localhost/o/n` are refused instead of read as shorthand.
const readPath = (value: string): Option.Option<string> => {
	const segments = value.split("/");
	if (segments.length === 2) {
		return Option.map(GitRemote.parseIdentity(`github.com/${value}`, { foldCase: "always" }), String);
	}
	const host = segments[0] ?? "";
	if (segments.length < 3 || !(host.includes(".") || BRACKETED_HOST_PATH.test(value))) return Option.none();
	return Option.map(GitRemote.parseIdentity(value, { foldCase: "always" }), String);
};

// The identity of a parsed address: a URL or scp form is the kit's reading of the text; a plain path is okfit's.
const fromForm =
	(value: string) =>
	(form: GitRemoteForm): Option.Option<string> => {
		switch (form._tag) {
			case "GitRemoteUrl":
			case "GitRemoteScp":
				return Option.map(GitRemote.parseIdentity(value, { foldCase: "always" }), String);
			case "GitRemotePath":
				return readPath(form.path);
			default:
				return Option.none();
		}
	};

// The kit strips every trailing `.git`; the canonical identity drops exactly one.
const trailingGitSuffixes = (text: string): number => {
	let count = 0;
	let rest = text.toLowerCase();
	while (rest.endsWith(".git")) {
		count++;
		rest = rest.slice(0, -4);
	}
	return count;
};

/**
 * Canonical repository identity: `host/owner/name`, lower-case, with no `.git` suffix and no trailing slash.
 * Accepts `owner/name` shorthand (GitHub), URL remotes (user, port and `[::1]` hosts allowed), and scp-like
 * `git@host:owner/name` remotes. Pure string work with no `node:` imports. @public
 *
 * @remarks
 * The address is read by `GitRemote.parseIdentity` from `@effected/git` (URL, scp or path form, as git reads it, so
 * an IPv6 literal and the scp-versus-path ambiguity are decided there); okfit's own rules are the ones around it: a
 * scheme-less path is `owner/name` shorthand or `host/owner/name`, never a longer path on GitHub, and the path needs at
 * least two segments after the host. A value carrying whitespace, `?` or `#`, an empty, `.` or `..` segment, or fewer
 * than two path segments after the host does not normalise.
 */
export class RepoIdentity {
	private constructor() {}

	/** The canonical identity of a repository reference, or `None` when it does not normalise. */
	static readonly normalize = (value: string): Option.Option<string> => {
		if (value === "" || WHITESPACE.test(value) || value.includes("?") || value.includes("#")) {
			return Option.none();
		}
		const trimmed = withoutTrailingSlashes(value);
		const schemeless = trimmed.replace("://", "");
		// An empty segment ("a//b") or a bare `.git` name is not an owner or a repository.
		if (schemeless.includes("//") || /(^|[/:])(\.git)+$/i.test(trimmed)) return Option.none();
		// `[::1]/a/b` is the canonical spelling of an IPv6 host; git's own rules would read its first `:` as scp.
		const key = BRACKETED_HOST_PATH.test(value)
			? readPath(value)
			: Option.flatMap(GitRemote.parse(value), fromForm(value));
		// host/owner/name: at least two path segments after the host.
		return Option.flatMap(key, (identity) => {
			if (identity.split("/").length < 3) return Option.none();
			const extra = trailingGitSuffixes(trimmed) - 1;
			return Option.some(extra > 0 ? `${identity}${".git".repeat(extra)}` : identity);
		});
	};

	/** True when both values normalize and the identities match. */
	static readonly equals = (a: string, b: string): boolean => {
		const left = RepoIdentity.normalize(a);
		const right = RepoIdentity.normalize(b);
		return Option.isSome(left) && Option.isSome(right) && left.value === right.value;
	};
}
