import { ToolFailure } from "@effected/mcp-kit";
import { plainLine } from "@okfit/engine";

/**
 * The longest piece of text from a bundle's files an answer carries (`purpose`, `description`, an issue or an error
 * message); a longer one is cut and ends with `…`.
 *
 * @internal
 */
export const DESCRIPTION_CAP = 500;

/** `text` cut to `limit` characters with a last character of `…`, never ending on half of a surrogate pair. */
const capped = (text: string, limit: number): string => {
	if (text.length <= limit) return text;
	const cut = text.slice(0, limit - 1);
	const last = cut.charCodeAt(cut.length - 1);
	return `${(last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut).trimEnd()}…`;
};

/**
 * Text that originates in a bundle's files (another repository's config keys, file names, front matter), as one
 * plain line for an answer: the engine's `plainLine` (invisible, bidi and TAG characters removed, line breaks and
 * controls to a space), cut to {@link DESCRIPTION_CAP} characters with a last character of `…` when cut.
 *
 * @internal
 */
export const untrustedLine = (text: string): string => capped(plainLine(text), DESCRIPTION_CAP);

/**
 * What an answer never carries from a bundle's files: line breaks, C0 and C1 controls, the bidi controls (U+202A-U+202E,
 * U+2066-U+2069, U+200E, U+200F, U+061C) and the TAG block (U+E0000-U+E007F). Every other character, whitespace and the
 * joiners ZWJ and ZWNJ included, belongs to a real name.
 */
const UNSAFE = /[\p{Cc}\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/gu;

/**
 * A name or path from a bundle's files, as an agent can pass it back: exactly what the engine reports unless it holds a
 * line break, a C0 or C1 control character, a bidi control or a TAG character, which are removed (to nothing, not to a
 * space). No whitespace is collapsed or trimmed, and the joiners ZWJ and ZWNJ stay, so a real file name is never
 * rewritten into another one. Use it for a `file`, an id or a path; use {@link untrustedLine} for prose.
 *
 * @internal
 */
export const withoutUnsafe = (text: string): string => text.replace(UNSAFE, "");

/**
 * Text that cannot be attributed to the project's own config: the errors and findings of the bundle set itself quote the
 * project's config but also a mounted checkout's root config verbatim, and a run error of a mounted bundle may name none
 * of its files. It is untrusted like any mounted text, so it is one plain line ({@link untrustedLine}'s `plainLine`), but
 * is cut at the kit's engine-echo limit (`ToolFailure.ENGINE_ECHO_LIMIT`, 2000) rather than 500.
 *
 * @internal
 */
export const unattributedLine = (text: string): string => capped(plainLine(text), ToolFailure.ENGINE_ECHO_LIMIT);

/**
 * The text of an error from loading or running a bundle: the project's own bundle is its own repository's content and
 * reads as the engine wrote it (all its lines, its full length); any other bundle is another repository's, so its
 * text is one plain capped line ({@link untrustedLine}).
 *
 * @internal
 */
export const bundleText = (text: string, own: boolean): string => (own ? text : untrustedLine(text));

/**
 * A finding of a run over a bundle with the text a bundle's files supplied made safe. `file` (a path inside the bundle,
 * whose name the bundle chose) goes through {@link withoutUnsafe}. `message` is left as the engine wrote it for a finding
 * of the project's own bundle (`ownName`), goes through {@link unattributedLine} for a finding of the set itself (no
 * `bundle`), and through {@link untrustedLine} for a finding of any other bundle.
 *
 * @internal
 */
export const cleanFinding =
	(ownName: string | undefined) =>
	<Finding extends { readonly message: string; readonly file: string; readonly bundle?: string }>(
		finding: Finding,
	): Finding => ({
		...finding,
		message:
			finding.bundle === undefined
				? unattributedLine(finding.message)
				: bundleText(finding.message, finding.bundle === ownName),
		file: withoutUnsafe(finding.file),
	});

/**
 * A report envelope (`validate_bundle`'s, `stale_report`'s with `all`) with the names it carries passed through
 * {@link withoutUnsafe}: the paths it names (`root`, each bundle's and config source's `path`) and the ids of its stale
 * and malformed concepts, which a mounted checkout's directory and file names supply.
 *
 * @internal
 */
export const cleanEnvelopePaths = <
	Envelope extends {
		readonly root: string;
		readonly bundles?: ReadonlyArray<{ readonly path: string }> | undefined;
		readonly config_sources?: ReadonlyArray<{ readonly path: string }> | undefined;
		readonly items?: ReadonlyArray<{ readonly id: string }> | undefined;
		readonly malformed?: ReadonlyArray<{ readonly id: string; readonly stale_after: string }> | undefined;
	},
>(
	envelope: Envelope,
): Envelope => ({
	...envelope,
	root: withoutUnsafe(envelope.root),
	...(envelope.bundles === undefined
		? {}
		: { bundles: envelope.bundles.map((bundle) => ({ ...bundle, path: withoutUnsafe(bundle.path) })) }),
	...(envelope.config_sources === undefined
		? {}
		: { config_sources: envelope.config_sources.map((source) => ({ ...source, path: withoutUnsafe(source.path) })) }),
	...(envelope.items === undefined
		? {}
		: { items: envelope.items.map((item) => ({ ...item, id: withoutUnsafe(item.id) })) }),
	...(envelope.malformed === undefined
		? {}
		: {
				malformed: envelope.malformed.map((item) => ({
					...item,
					id: withoutUnsafe(item.id),
					stale_after: withoutUnsafe(item.stale_after),
				})),
			}),
});
