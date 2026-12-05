/**
 * Characters that draw nothing but can carry text a reader does not see: format characters (zero-width, bidi
 * controls, soft hyphen, BOM), private-use and unassigned code points, the Unicode TAG block, variation selectors and
 * the invisible fillers. The agent plugin's hook removes the same set.
 */
const INVISIBLE =
	// biome-ignore lint/suspicious/noMisleadingCharacterClass: the class lists combining and joining characters on purpose, to remove them
	/[\p{Cf}\p{Co}\p{Cs}\p{Cn}\u{E0000}-\u{E007F}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFFA0\uFFFC]/gu;

/** C0 and C1 control characters, with the Unicode line and paragraph separators. */
const BREAKS = /[\p{Cc}\u2028\u2029]/gu;

/**
 * Removes the invisible, bidi and TAG characters a reader cannot see (the one definition the CLI's `oneLine` and
 * {@link plainLine} share).
 *
 * @public
 */
export const stripHidden = (text: string): string => text.replace(INVISIBLE, "");

/**
 * Text from another repository as one plain line: invisible, bidi and TAG characters removed, every C0 and C1 control
 * character and line break (including U+2028 and U+2029) turned into a space, runs of whitespace collapsed to one space
 * and the ends trimmed. An escape sequence loses its ESC but keeps its visible text (`[31m`). Pure; no terminal is
 * assumed.
 *
 * @public
 */
export const plainLine = (text: string): string => stripHidden(text).replace(BREAKS, " ").replace(/\s+/gu, " ").trim();

/**
 * The longest piece of prose from a bundle's files an answer carries; a longer one is cut and ends with `…`.
 *
 * @public
 */
export const UNTRUSTED_LINE_CAP = 500;

/**
 * `text` cut to `limit` characters ending in `…`, never ending on half a surrogate pair; unchanged when not longer.
 *
 * @public
 */
export const cappedLine = (text: string, limit: number): string => {
	if (text.length <= limit) return text;
	const cut = text.slice(0, limit - 1);
	const last = cut.charCodeAt(cut.length - 1);
	return `${(last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut).trimEnd()}…`;
};

/**
 * Text that originates in a bundle's files as one plain line: {@link plainLine}, cut to {@link UNTRUSTED_LINE_CAP}
 * characters with a last character of `…` when cut.
 *
 * @public
 */
export const untrustedLine = (text: string): string => cappedLine(plainLine(text), UNTRUSTED_LINE_CAP);

/**
 * What an answer never carries from a bundle's files: line breaks, C0 and C1 controls, the bidi controls (U+202A-U+202E,
 * U+2066-U+2069, U+200E, U+200F, U+061C) and the TAG block (U+E0000-U+E007F). Every other character, whitespace and the
 * joiners ZWJ and ZWNJ included, belongs to a real name.
 */
const UNSAFE = /[\p{Cc}\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/gu;

/**
 * A name or path from a bundle's files, as a caller can pass it back: exactly what the engine reports unless it holds a
 * line break, a control character, a bidi control or a TAG character, which are removed (to nothing, not to a space).
 * No whitespace is collapsed or trimmed, and the joiners ZWJ and ZWNJ stay. Use it for a file, an id or a path; use
 * {@link untrustedLine} for prose.
 *
 * @public
 */
export const withoutUnsafe = (text: string): string => text.replace(UNSAFE, "");
