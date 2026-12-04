import { plainLine } from "@okfit/engine";

/**
 * The longest piece of text from a bundle's files an answer carries (`purpose`, `description`, an issue or an error
 * message); a longer one is cut and ends with `…`.
 *
 * @internal
 */
export const DESCRIPTION_CAP = 500;

/**
 * Text that originates in a bundle's files (another repository's config keys, file names, front matter), as one
 * plain line for an answer: the engine's `plainLine` (invisible, bidi and TAG characters removed, line breaks and
 * controls to a space), cut to {@link DESCRIPTION_CAP} characters with a last character of `…` when cut.
 *
 * @internal
 */
export const untrustedLine = (text: string): string => {
	const line = plainLine(text);
	if (line.length <= DESCRIPTION_CAP) return line;
	const cut = line.slice(0, DESCRIPTION_CAP - 1);
	// Never end on half of a surrogate pair.
	const last = cut.charCodeAt(cut.length - 1);
	return `${(last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut).trimEnd()}…`;
};

/**
 * A finding of a run over a bundle with the text a bundle's files supplied made safe: `message` through
 * {@link untrustedLine} and `file` (a path inside the bundle, whose name the bundle chose) through `plainLine`.
 *
 * @internal
 */
export const cleanFinding = <Finding extends { readonly message: string; readonly file: string }>(
	finding: Finding,
): Finding => ({ ...finding, message: untrustedLine(finding.message), file: plainLine(finding.file) });
