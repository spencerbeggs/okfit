import { Fmt } from "@effected/cli-kit";
import { stripHidden } from "@okfit/engine";

/**
 * Text drawn on one terminal line: `Fmt.sanitize` removes escape sequences and
 * other control characters and turns a tab into a space; invisible characters
 * (`stripHidden`, from the engine) are removed; each run of line breaks (LF, CR, U+2028,
 * U+2029) then prints as one space, so a value from a file cannot forge a
 * second line or hide text from the reader.
 *
 * @internal
 */
export const oneLine = (text: string): string => stripHidden(Fmt.sanitize(text)).replace(/[\r\n\u2028\u2029]+/g, " ");
