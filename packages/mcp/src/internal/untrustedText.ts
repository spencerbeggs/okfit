import { ToolFailure } from "@effected/mcp-kit";
import { plainLine } from "@okfit/engine";

/**
 * The longest piece of text from a bundle's files an answer carries (`purpose`, `description`, an issue or an error
 * message); a longer one is cut and ends with `…`.
 *
 * @internal
 */
export const DESCRIPTION_CAP = 500;

/** `text` cut to `limit` characters with a last character of `…`, never ending on half of a surrogate pair. */
const capped = (text: string, limit: number): string => {
	if (text.length <= limit) return text;
	const cut = text.slice(0, limit - 1);
	const last = cut.charCodeAt(cut.length - 1);
	return `${(last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut).trimEnd()}…`;
};

/**
 * Text that originates in a bundle's files (another repository's config keys, file names, front matter), as one
 * plain line for an answer: the engine's `plainLine` (invisible, bidi and TAG characters removed, line breaks and
 * controls to a space), cut to {@link DESCRIPTION_CAP} characters with a last character of `…` when cut.
 *
 * @internal
 */
export const untrustedLine = (text: string): string => capped(plainLine(text), DESCRIPTION_CAP);

/**
 * What an answer never carries from a bundle's files: line breaks, C0 and C1 controls, the bidi controls (U+202A-U+202E,
 * U+2066-U+2069, U+200E, U+200F, U+061C) and the TAG block (U+E0000-U+E007F). Every other character, whitespace and the
 * joiners ZWJ and ZWNJ included, belongs to a real name.
 */
const UNSAFE = /[\p{Cc}\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/gu;

/** {@link UNSAFE} except the line break and the tab a multi-line message keeps. */
const UNSAFE_KEEPING_LINES =
	/(?![\n\t])[\p{Cc}\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/gu;

/**
 * A name or path from a bundle's files, as an agent can pass it back: exactly what the engine reports unless it holds a
 * line break, a C0 or C1 control character, a bidi control or a TAG character, which are removed (to nothing, not to a
 * space). No whitespace is collapsed or trimmed, and the joiners ZWJ and ZWNJ stay, so a real file name is never
 * rewritten into another one. Use it for a `file`, an id or a path; use {@link untrustedLine} for prose.
 *
 * @internal
 */
export const withoutUnsafe = (text: string): string => text.replace(UNSAFE, "");

/**
 * Text whose source is the project's own config but that may quote a checkout's files too (the findings and errors of
 * the bundle set itself), so it cannot be attributed to one or the other: its line breaks and tabs stay, as the
 * project's own messages are written, every other control, bidi and TAG character is removed, and it is cut at the
 * kit's engine-echo limit (`ToolFailure.ENGINE_ECHO_LIMIT`) with `…`.
 *
 * @internal
 */
export const unattributedText = (text: string): string =>
	capped(text.replace(UNSAFE_KEEPING_LINES, ""), ToolFailure.ENGINE_ECHO_LIMIT);

/**
 * The text of an error from loading or running a bundle: the project's own bundle is its own repository's content and
 * reads as the engine wrote it (all its lines, its full length); any other bundle is another repository's, so its
 * text is one plain capped line ({@link untrustedLine}).
 *
 * @internal
 */
export const bundleText = (text: string, own: boolean): string => (own ? text : untrustedLine(text));

/**
 * A finding of a run over a bundle with the text a bundle's files supplied made safe. `file` (a path inside the bundle,
 * whose name the bundle chose) goes through {@link withoutUnsafe}. `message` is left as the engine wrote it for a finding
 * of the project's own bundle (`ownName`), goes through {@link unattributedText} for a finding of the set itself (no
 * `bundle`), and through {@link untrustedLine} for a finding of any other bundle.
 *
 * @internal
 */
export const cleanFinding =
	(ownName: string | undefined) =>
	<Finding extends { readonly message: string; readonly file: string; readonly bundle?: string }>(
		finding: Finding,
	): Finding => ({
		...finding,
		message:
			finding.bundle === undefined
				? unattributedText(finding.message)
				: bundleText(finding.message, finding.bundle === ownName),
		file: withoutUnsafe(finding.file),
	});
