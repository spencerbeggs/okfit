import { UntrustedText } from "@effected/kit";

/**
 * Text from another repository as one plain line: the kit's `UntrustedText.line` with no cap. Invisible, bidi and TAG
 * characters are removed, every C0 and C1 control character and line break turns into a space, runs of whitespace
 * collapse to one space and the ends are trimmed. An escape sequence loses its ESC but keeps its visible text
 * (`[31m`). Pure; no terminal is assumed. Cut it where an answer has a limit with `UntrustedText.line(text, { limit })`.
 *
 * @public
 */
export const plainLine = (text: string): string => UntrustedText.line(text, { limit: Number.POSITIVE_INFINITY });

/**
 * The longest piece of prose from a bundle's files an answer carries; a longer one is cut and ends with `…`.
 *
 * @public
 */
export const UNTRUSTED_LINE_CAP = 500;

/**
 * Text that originates in a bundle's files as one plain line: the kit's `UntrustedText.line`, cut to
 * {@link UNTRUSTED_LINE_CAP} characters (the ellipsis counted) with a last character of `…` when cut.
 *
 * @public
 */
export const untrustedLine = (text: string): string => UntrustedText.line(text, { limit: UNTRUSTED_LINE_CAP });
