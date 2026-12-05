import { ToolFailure } from "@effected/mcp-kit";
import { UNTRUSTED_LINE_CAP, cappedLine, plainLine, untrustedLine, withoutUnsafe } from "@okfit/engine";

/**
 * The longest piece of text from a bundle's files an answer carries (`purpose`, `description`, an issue or an error
 * message); a longer one is cut and ends with `…`.
 *
 * @internal
 */
export const DESCRIPTION_CAP = UNTRUSTED_LINE_CAP;

const capped = cappedLine;

/**
 * Text that originates in a bundle's files, as one plain line for an answer: the engine's `untrustedLine`.
 *
 * @internal
 */
/**
 * A name or path from a bundle's files, as an agent can pass it back: the engine's `withoutUnsafe`. Use it for a
 * `file`, an id or a path; use {@link untrustedLine} for prose.
 *
 * @internal
 */
export { untrustedLine, withoutUnsafe };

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
