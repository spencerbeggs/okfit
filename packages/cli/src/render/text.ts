import { Fmt } from "@effected/cli-kit";

/**
 * Characters that draw nothing but can carry text a reader does not see: format characters (zero-width, bidi
 * controls, soft hyphen, BOM), private-use and unassigned code points, the Unicode TAG block, variation selectors and
 * the invisible fillers. The agent plugin's hook removes the same set.
 */
const INVISIBLE =
	// biome-ignore lint/suspicious/noMisleadingCharacterClass: the class lists combining and joining characters on purpose, to remove them
	/[\p{Cf}\p{Co}\p{Cs}\p{Cn}\u{E0000}-\u{E007F}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFFA0\uFFFC]/gu;

/**
 * Text drawn on one terminal line: `Fmt.sanitize` removes escape sequences and
 * other control characters and turns a tab into a space; invisible characters
 * (see `INVISIBLE`) are removed; each run of line breaks (LF, CR, U+2028,
 * U+2029) then prints as one space, so a value from a file cannot forge a
 * second line or hide text from the reader.
 *
 * @internal
 */
export const oneLine = (text: string): string =>
	Fmt.sanitize(text)
		.replace(INVISIBLE, "")
		.replace(/[\r\n\u2028\u2029]+/g, " ");
