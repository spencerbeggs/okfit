/**
 * Markdown escaping for text another repository wrote.
 *
 * @packageDocumentation
 */

/** The characters Markdown gives a meaning to: backslash, backtick, emphasis, braces, brackets, headings, lists, rules, tables, tags. */
const SPECIAL = /[\\`*_{}[\]()#+\-.!|<>]/gu;

/**
 * Backslash-escapes `\ ` * _ { } [ ] ( ) # + - . ! | < >` so `text` renders as literal characters, never as an image,
 * a link or a heading in the client's hover.
 *
 * @internal
 */
export const escapeMarkdown = (text: string): string => text.replace(SPECIAL, "\\$&");
