/** Characters spelled by code point, so the source stays ASCII. */
const cp = (code: number): string => String.fromCodePoint(code);

/** U+202E RIGHT-TO-LEFT OVERRIDE. */
export const RLO = cp(0x202e);
/** U+E0041 TAG LATIN CAPITAL LETTER A. */
export const TAG_A = cp(0xe0041);
/** U+0007 BELL, a C0 control. */
export const BEL = cp(0x07);
/** U+00A0 NO-BREAK SPACE. */
export const NBSP = cp(0xa0);
/** U+200C ZERO WIDTH NON-JOINER. */
export const ZWNJ = cp(0x200c);

/** Matches one character an answer must never carry from a bundle's files: breaks, controls, bidi controls, TAG characters. */
export const UNSAFE = new RegExp(
	`[\\p{Cc}${cp(0x2028)}${cp(0x2029)}${cp(0x61c)}${cp(0x200e)}${cp(0x200f)}${cp(0x202a)}-${cp(0x202e)}${cp(0x2066)}-${cp(0x2069)}${cp(0xe0000)}-${cp(0xe007f)}]`,
	"u",
);

/** Every string in a JSON-like value (keys excluded), except under a key in `skip` (a concept's own text). */
export const stringsOf = (value: unknown, skip: ReadonlyArray<string> = []): ReadonlyArray<string> => {
	if (typeof value === "string") return [value];
	if (Array.isArray(value)) return value.flatMap((item) => stringsOf(item, skip));
	if (value !== null && typeof value === "object") {
		return Object.entries(value).flatMap(([key, item]) => (skip.includes(key) ? [] : stringsOf(item, skip)));
	}
	return [];
};

/** A line break of any kind: LF, CR, U+2028, U+2029. */
export const LINE_BREAK = new RegExp(`[\\n\\r${cp(0x2028)}${cp(0x2029)}]`, "u");
