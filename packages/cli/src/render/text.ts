import { Fmt } from "@effected/cli-kit";
import { UntrustedText } from "@effected/kit";

/**
 * Text drawn on one terminal line: `Fmt.sanitize` removes escape sequences and other control characters and turns a
 * tab into a space; each run of line breaks (LF, CR, U+2028, U+2029) then prints as one space, so a value from a file
 * cannot forge a second line; and the kit's `UntrustedText.line` in `whitespace: "preserve"` mode removes invisible,
 * bidi and TAG characters and turns any other control, no-break or wide space into one space. The spaces already in the
 * text stay as they are and neither end is trimmed, so a row padded with two spaces keeps its columns. The result is not
 * capped.
 *
 * @internal
 */
export const oneLine = (text: string): string =>
	UntrustedText.line(Fmt.sanitize(text).replace(/[\r\n\u2028\u2029]+/g, " "), {
		limit: Number.POSITIVE_INFINITY,
		whitespace: "preserve",
	});
