import { Fmt } from "@effected/cli-kit";
import type { Git } from "@effected/git";
import type { ToolRefusal } from "@effected/mcp-kit";
import type { AppDirs, Xdg } from "@effected/xdg";
import { Bundle } from "@okfit/core";
import type { BundleEntry } from "@okfit/engine";
import { describeBundle, runContextSet } from "@okfit/engine";
import type { FileSystem, Path } from "effect";
import { Effect, Option } from "effect";
import type { ListBundlesSuccess } from "../schema/tools.js";
import { resolveSet } from "./servedSet.js";

/**
 * The longest `purpose` or `description` `list_bundles` returns; a longer one is cut and ends with `…`.
 *
 * @internal
 */
export const DESCRIPTION_CAP = 500;

/** Text on one line: escape sequences and control characters removed, each run of line breaks one space. */
const oneLine = (text: string): string => Fmt.sanitize(text).replace(/[\r\n\p{Zl}\p{Zp}]+/gu, " ");

/** `oneLine`, cut to {@link DESCRIPTION_CAP} characters with a last character of `…` when cut. */
const capped = (text: string): string => {
	const line = oneLine(text);
	if (line.length <= DESCRIPTION_CAP) return line;
	const cut = line.slice(0, DESCRIPTION_CAP - 1);
	// Never end on half of a surrogate pair.
	const last = cut.charCodeAt(cut.length - 1);
	return `${last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut}…`;
};

/**
 * The bundles of the project's set as `list_bundles` and `okf://bundles` report them. The shared fields come from the
 * engine's `describeBundle` (what `okfit validate --format json` prints), `purpose` and `description` from the engine's
 * `runContextSet`. Each present bundle is loaded on its own so one that fails to load is a row with `concepts: null`,
 * not a failed call (the engine's `loadSet` fails the whole set). A bundle that is not present is read no further.
 *
 * @internal
 */
export const bundleList = (
	projectRoot: string,
): Effect.Effect<ListBundlesSuccess, ToolRefusal, FileSystem.FileSystem | Path.Path | AppDirs | Xdg | Git> =>
	Effect.gen(function* () {
		const set = yield* resolveSet(projectRoot);
		const context = yield* runContextSet({ set });
		const rows = yield* Effect.forEach(set.bundles, (entry: BundleEntry, index) =>
			Effect.gen(function* () {
				const loaded =
					entry.state === "present"
						? yield* Bundle.load({ root: entry.root }).pipe(Effect.option, Effect.map(Option.getOrUndefined))
						: undefined;
				const shared = describeBundle(set.projectRoot, entry, loaded);
				const about = context.bundles[index];
				return {
					...shared,
					purpose: about?.purpose === undefined ? null : capped(about.purpose),
					description: about?.description === undefined ? null : capped(about.description),
					concepts: loaded === undefined ? null : shared.concepts,
					...(entry.readOnlyBy === undefined ? {} : { read_only_by: [...entry.readOnlyBy] }),
				};
			}),
		);
		return {
			project_root: set.projectRoot,
			own: Option.match(set.own, { onNone: () => null, onSome: (entry) => entry.name }),
			bundles: rows,
		};
	});
