import { Option } from "effect";

// scp-like remote: `git@host:owner/name.git`.
const SCP = /^[^@/:\s]+@([^:/\s]+):(.+)$/;
// URL remote: `scheme://[user@]host[:port]/owner/name`.
const URL_FORM = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i;
const WHITESPACE = /\s/;

const fromParts = (host: string, path: string): Option.Option<string> => {
	const trimmed = path.replace(/\/+$/, "").replace(/\.git$/i, "");
	const segments = trimmed.split("/");
	if (segments.length < 2 || segments.some((segment) => segment === "")) {
		return Option.none();
	}
	return Option.some(`${host}/${segments.join("/")}`.toLowerCase());
};

/**
 * Canonical repository identity: `host/owner/name`, lower-case, with no `.git` suffix and no trailing slash.
 * Accepts `owner/name` shorthand (GitHub), https and ssh URLs, and scp-like `git@host:owner/name` remotes.
 * Pure string work with no `node:` imports. @public
 */
export class RepoIdentity {
	private constructor() {}

	/** The canonical identity of a repository reference, or `None` for empty text, text with whitespace, or fewer than two path segments after the host. */
	static readonly normalize = (value: string): Option.Option<string> => {
		if (value === "" || WHITESPACE.test(value)) {
			return Option.none();
		}
		const url = URL_FORM.exec(value);
		if (url !== null) {
			return fromParts(url[1] as string, url[2] as string);
		}
		const scp = SCP.exec(value);
		if (scp !== null) {
			return fromParts(scp[1] as string, scp[2] as string);
		}
		// Shorthand: exactly `owner/name`, no scheme or host.
		const segments = value.split("/");
		return segments.length === 2 && !value.includes(":") ? fromParts("github.com", value) : Option.none();
	};

	/** True when both values normalize and the identities match. */
	static readonly equals = (a: string, b: string): boolean => {
		const left = RepoIdentity.normalize(a);
		const right = RepoIdentity.normalize(b);
		return Option.isSome(left) && Option.isSome(right) && left.value === right.value;
	};
}
