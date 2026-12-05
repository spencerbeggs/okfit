import { Cancelled, CliInteractive } from "@effected/cli-kit";
import type { MultiSelectSection } from "@effected/cli-kit/ui";
import { CliUi, Confirm } from "@effected/cli-kit/ui";
import type {
	BundleEntry,
	BundleSet,
	ChangeSince,
	PickerCandidate,
	VerifyBundlePlan,
	VerifySetPlan,
} from "@okfit/engine";
import { loadPreviews, repositoryTrustFor } from "@okfit/engine";
import type { DateTime } from "effect";
import { Console, Effect, Path } from "effect";
import { bundleHeading } from "../internal/bundle-set.js";
import { oneLine } from "../render/text.js";
import { notCurrentReason, refusalLine } from "../render/verify.js";

/** One bundle's part of what the picker decided: attest exactly these ids in `entry`, as `by`. */
export interface PickedBundle {
	readonly entry: BundleEntry;
	readonly by: string;
	readonly ids: ReadonlyArray<string>;
}

/**
 * What the picker decided: the bundles with a selection, in set order, each with its picked ids, and whether to
 * settle drafts (one choice for the whole selection).
 */
export interface PickedConcepts {
	readonly bundles: ReadonlyArray<PickedBundle>;
	readonly promote: boolean;
}

/**
 * Where {@link pickConcepts} gets its rows, and what it says about them.
 *
 * @remarks
 * `plan` is what the run would do in each bundle: a bundle that accepts the user offers rows, a bundle that refuses
 * them is drawn as one line with its reason and offers none. `E` and `R` are what planning may fail with and require;
 * the engine's `planVerifySet` fails with nothing.
 *
 * @public
 */
export interface PickerSource<E = never, R = never> {
	readonly plan: Effect.Effect<VerifySetPlan, E, R>;
	/** The line printed for a bundle when its plan yields no rows. */
	readonly empty: (by: string) => string;
	/** The list screen's title. */
	readonly message: string;
}

/**
 * A plan of one `Ready` bundle from the rows its loader read, with no access check and no refusal: the route the
 * commands that still act on one bundle take until they plan over the set (`planVerifySet`).
 */
export const readyPlan = <E, R>(
	entry: BundleEntry,
	rows: Effect.Effect<Omit<ReadyPlan, "_tag" | "entry">, E, R>,
): Effect.Effect<VerifySetPlan, E, R> =>
	Effect.map(rows, (loaded) => ({ bundles: [{ _tag: "Ready", entry, ...loaded }] }));

/** A bundle of a plan that accepts the user. */
type ReadyPlan = Extract<VerifyBundlePlan, { readonly _tag: "Ready" }>;

/** What a picker row stands for: a bundle (its place among the plan's `Ready` bundles) and a concept id of it. */
export interface PickerRow {
	readonly bundle: number;
	readonly id: string;
}

/** Joins a bundle's name and a concept id into a row key: two bundles may hold the same id. */
const KEY_SEPARATOR = String.fromCharCode(0);

/** The key of the row for `id` in `entry`. */
const rowKey = (entry: BundleEntry, id: string): string => `${entry.name}${KEY_SEPARATOR}${id}`;

/** One compact row: id, status, how many other actors already attested it, then `drifted` (its verification no longer binds) and `stale` markers. */
export const pickerLabel = (candidate: PickerCandidate): string => {
	const id = oneLine(candidate.id);
	const base =
		candidate.otherAttestations === 0
			? `${id}  ${candidate.status}`
			: `${id}  ${candidate.status}  ${candidate.otherAttestations} other attestation(s)`;
	const markers = [...(candidate.integrity === "drifted" ? ["drifted"] : []), ...(candidate.stale ? ["stale"] : [])];
	return markers.length === 0 ? base : `${base}  ${markers.join("  ")}`;
};

const detailOf = (candidate: PickerCandidate): string | undefined => {
	const { title, description } = candidate;
	if (title !== null && description !== null) return oneLine(`${title} — ${description}`);
	const one = title ?? description;
	return one === null ? undefined : oneLine(one);
};

/**
 * A bundle's candidates grouped into one section per type, in candidate order. `heading` is the section title's
 * prefix: without it a section is titled by its type alone (the one-bundle picker), with it
 * `<heading> · <type>`, so the one header the list keeps in view when it scrolls still names the bundle.
 */
export const pickerSections = (
	ready: ReadonlyArray<ReadyPlan>,
	headings?: ReadonlyArray<string>,
): ReadonlyArray<MultiSelectSection<PickerRow>> =>
	ready.flatMap((bundle, index) => {
		const byType = new Map<string, Array<PickerCandidate>>();
		for (const candidate of bundle.candidates) {
			const rows = byType.get(candidate.type);
			if (rows === undefined) byType.set(candidate.type, [candidate]);
			else rows.push(candidate);
		}
		return [...byType].map(([type, rows]) => ({
			title: headings === undefined ? oneLine(type) : `${headings[index] ?? ""} · ${oneLine(type)}`,
			items: rows.map((candidate) => {
				const detail = detailOf(candidate);
				return {
					key: rowKey(bundle.entry, candidate.id),
					label: pickerLabel(candidate),
					value: { bundle: index, id: candidate.id },
					...(detail === undefined ? {} : { detail }),
				};
			}),
		}));
	});

/**
 * The picker screen over `sections`. It is the one screen that can pin lines under the list and draw a diff preview
 * beside it, so it serves a list with a drifted row or with lines to pin; any other list is the kit's stock one. The
 * previews are read before the screen mounts (git runs no process while a frame is drawn), each under its own
 * bundle's repository trust, and only when the run is interactive, since otherwise the prompt fails `NotInteractive`
 * without mounting. The screen's module, and with it React and Ink, loads only when it mounts.
 */
const screenPrompt = (input: {
	readonly message: string;
	readonly sections: ReadonlyArray<MultiSelectSection<PickerRow>>;
	readonly ready: ReadonlyArray<ReadyPlan>;
	readonly footer: ReadonlyArray<string>;
	readonly pane: boolean;
}) =>
	Effect.gen(function* () {
		const candidates = new Map<string, PickerCandidate>();
		const previews = new Map<string, ChangeSince>();
		const interactive = yield* CliInteractive;
		for (const bundle of input.ready) {
			for (const candidate of bundle.candidates) candidates.set(rowKey(bundle.entry, candidate.id), candidate);
			if (!input.pane || !interactive) continue;
			const loaded = yield* loadPreviews(bundle.candidates).pipe(repositoryTrustFor(bundle.entry));
			for (const [id, preview] of loaded) previews.set(rowKey(bundle.entry, id), preview);
		}
		return yield* CliUi.prompt(
			CliUi.lazy(() =>
				import("./verify-preview.js").then((module) => ({
					default: module.previewScreen({
						message: input.message,
						sections: input.sections,
						candidates,
						previews,
						footer: input.footer,
						pane: input.pane,
					}),
				})),
			),
		);
	});

/**
 * The picker over a plan: list what each bundle that accepts the user offers, let the person pick, confirm.
 *
 * @remarks
 * With one `Ready` bundle and no `Refused` one this is the one-bundle picker: sections by type, no bundle heading.
 * Otherwise each `Ready` bundle's sections are titled `<bundle heading>  (verifying as <by>) · <type>`, and a bundle
 * that refuses the user, or has nothing to offer, is one line pinned under the list: it has no rows, so it cannot be
 * focused or selected. A row's key is its bundle's name and its id, so the same id in two bundles is two rows. When a
 * row is drifted the list gains a preview pane showing the highlighted row's diff since its verification was bound.
 * `at` and `now` are the times `source.plan` was made with; the picker reads neither.
 *
 * Resolves to `undefined` (after printing why) when there is nothing to do, with no screen mounted: each `Ready`
 * bundle's `source.empty` line (under its heading when there are several) on stdout and each refusal on stderr. Fails
 * `Cancelled` on Esc, `q`, Ctrl-C or a "no" answer, and `NotInteractive` when no screen can mount. Writes nothing.
 */
export const pickConcepts = <E, R>(
	input: {
		readonly set: BundleSet;
		readonly at?: DateTime.Utc;
		readonly now?: DateTime.Utc;
	},
	source: PickerSource<E, R>,
) =>
	Effect.gen(function* () {
		const path = yield* Path.Path;
		const plan = yield* source.plan;
		const ready = plan.bundles.filter((bundle): bundle is ReadyPlan => bundle._tag === "Ready");
		const refused = plan.bundles.filter(
			(bundle): bundle is Extract<VerifyBundlePlan, { readonly _tag: "Refused" }> => bundle._tag === "Refused",
		);
		const grouped = ready.length > 1 || refused.length > 0;
		const headings = ready.map(
			(bundle) => `${bundleHeading(input.set, bundle.entry, path)}  (verifying as ${oneLine(bundle.by)})`,
		);

		for (const bundle of ready) {
			for (const entry of bundle.leftOut) {
				const why = entry.notCurrent === undefined ? entry.reason : notCurrentReason(entry.notCurrent);
				const where = grouped ? ` (${oneLine(bundle.entry.name)})` : "";
				yield* Console.log(oneLine(`left out ${entry.id}${where}: ${why}`));
			}
		}

		const offering = ready.filter((bundle) => bundle.candidates.length > 0);
		if (offering.length === 0) {
			for (const bundle of ready) {
				if (ready.length > 1) yield* Console.log(bundleHeading(input.set, bundle.entry, path));
				// Rows that exist but were all left out: the source's "nothing to do" wording would be false.
				yield* Console.log(
					oneLine(
						bundle.leftOut.length > 0
							? "nothing to verify now: every candidate was left out, for the reason on its line above"
							: source.empty(oneLine(bundle.by)),
					),
				);
			}
			for (const bundle of refused) yield* Console.error(refusalLine(input.set, bundle, path));
			return undefined;
		}

		const sections = pickerSections(ready, grouped ? headings : undefined);
		const footer = [
			...ready.flatMap((bundle, index) =>
				bundle.candidates.length === 0 && grouped ? [`${headings[index] ?? ""}: nothing to verify`] : [],
			),
			...refused.map((bundle) => refusalLine(input.set, bundle, path)),
		];
		const drifted = ready.some((bundle) => bundle.candidates.some((candidate) => candidate.integrity === "drifted"));
		// A drifted row gets the diff preview and a list with lines to pin gets its footer; any other list is the stock one.
		const picks = yield* screenPrompt({ message: source.message, sections, ready, footer, pane: drifted });
		if (picks.length === 0) {
			yield* Console.log("nothing selected; nothing written");
			return undefined;
		}

		const chosen = ready.flatMap((bundle, index) => {
			const ids = picks.filter((pick) => pick.bundle === index).map((pick) => pick.id);
			return ids.length === 0 ? [] : [{ bundle, ids }];
		});
		const drafts = chosen.reduce(
			(count, { bundle, ids }) =>
				count +
				bundle.candidates.filter((candidate) => ids.includes(candidate.id) && candidate.status === "draft").length,
			0,
		);
		const total = picks.length;
		if (grouped) {
			// The confirm question is one line the terminal may cut: name every bundle that will be written, in full.
			for (const { bundle, ids } of chosen) {
				yield* Console.log(
					`${bundleHeading(input.set, bundle.entry, path)}: ${ids.length} concept(s) as ${oneLine(bundle.by)}`,
				);
			}
		}
		const answer = yield* CliUi.prompt(
			Confirm.screen({
				message: grouped
					? `Attest ${total} concept(s) in ${chosen.length} bundle(s)?`
					: `Attest ${total} concept(s) as ${oneLine(chosen[0]?.bundle.by ?? "")}?`,
				initial: true,
				toggles: drafts > 0 ? [{ key: "promote", label: `promote ${drafts} draft(s) to stable`, value: true }] : [],
			}),
		);
		if (!answer.confirmed) return yield* new Cancelled({ reason: "escape" });
		return {
			bundles: chosen.map(({ bundle, ids }) => ({ entry: bundle.entry, by: bundle.by, ids })),
			promote: answer.toggles.promote ?? false,
		} satisfies PickedConcepts;
	});
