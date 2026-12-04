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
