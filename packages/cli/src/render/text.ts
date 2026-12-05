import { Fmt } from "@effected/cli-kit";
import { UntrustedText } from "@effected/kit";

/**
 * Text drawn on one terminal line: `Fmt.sanitize` removes escape sequences and other control characters and turns a
 * tab into a space; each run of line breaks (LF, CR, U+2028, U+2029) then prints as one space, so a value from a file
 * cannot forge a second line; and the kit's `UntrustedText.line` cleans every space-separated word (invisible, bidi and
 * TAG characters removed). The spaces between words stay as they are: a row padded with two spaces keeps its columns.
 *
 * @internal
 */
export const oneLine = (text: string): string =>
	Fmt.sanitize(text)
		.replace(/[\r\n\u2028\u2029]+/g, " ")
		.split(" ")
		.map((word) => UntrustedText.line(word, { limit: Number.POSITIVE_INFINITY }))
		.join(" ");
