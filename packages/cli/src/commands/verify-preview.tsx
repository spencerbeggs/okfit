import { Doc, Fmt } from "@effected/cli-kit";
import type { MultiSelectSection, MultiSelectState, Screen, ScreenControl, ViewportRow } from "@effected/cli-kit/ui";
import {
	DocView,
	KeyHelp,
	MultiSelect,
	Styled,
	Viewport,
	useGlyphs,
	useKeys,
	useTerminalSize,
} from "@effected/cli-kit/ui";
import type { ChangeSince, PickerCandidate } from "@okfit/engine";
import { Box, Text } from "ink";
import type { ReactElement } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { oneLine } from "../render/text.js";
import type { PickerRow } from "./verify-picker.js";

/**
 * What the picker screen draws: the picker's sections (item values name a bundle and a concept id), the candidate
 * behind each row and the drifted rows' previews (both by the row's key), the lines pinned under the list, and whether
 * the diff pane is drawn at all.
 */
export interface PreviewScreenOptions {
	readonly message: string;
	readonly sections: ReadonlyArray<MultiSelectSection<PickerRow>>;
	/** The candidate behind each row, by the row's key. */
	readonly candidates: ReadonlyMap<string, PickerCandidate>;
	/** The diff of each drifted row, by the row's key. */
	readonly previews: ReadonlyMap<string, ChangeSince>;
	/**
	 * Lines drawn under the list, outside its scrolling window: a bundle that refused the user, or one with nothing to
	 * offer. They are not rows, so the cursor never stops on them and a long list never scrolls them away.
	 */
	readonly footer: ReadonlyArray<string>;
	/** Draw the highlighted row's diff beside (or under) the list; without it the list uses the whole screen. */
	readonly pane: boolean;
	/** Told how many of `footer`'s lines the screen draws, now and whenever the terminal is resized. */
	readonly onFooterShown?: (lines: number) => void;
}

/** At this many usable columns or more the preview sits beside the list; below it, under the list. */
const SIDE_BY_SIDE = 100;
/** The list pane's share of a side-by-side layout. */
const LIST_SHARE = 0.45;
/** The message line above and the key help below. */
const CHROME = 2;
const GAP = 2;
/** The footer shows at most a quarter of the screen's height: the rest is a count. */
const footerLimit = (height: number): number => Math.max(1, Math.floor(height / 4));

/**
 * Fits `lines` in `allowed` terminal lines. All of them when they fit; otherwise all but one of the allowed lines
 * (none when only one is allowed) and a last line counting what is not drawn. `shown` is how many of `lines` are
 * drawn, from the first.
 */
const fitFooter = (
	lines: ReadonlyArray<string>,
	allowed: number,
): { readonly drawn: ReadonlyArray<string>; readonly shown: number } => {
	if (lines.length <= allowed) return { drawn: lines, shown: lines.length };
	if (allowed < 1) return { drawn: [], shown: 0 };
	const shown = allowed - 1;
	const hidden = lines.length - shown;
	return { drawn: [...lines.slice(0, shown), `and ${hidden} more line(s) not shown`], shown };
};

/**
 * The patch from its first hunk on: the `diff --git`, `index`, `---` and `+++`
 * lines name the one file the row already names, and `---`/`+++` would be
 * painted as a removal and an addition. Each line is cleaned with `oneLine`
 * (the diff text is file content from a repository that may belong to someone
 * else: the kit's `Doc.diffText` only strips escape sequences, so bidi, invisible
 * and TAG characters would reach the frame), and a lone carriage return becomes
 * a space before the lines are counted: the kit would otherwise draw it as a line
 * break the count and the cap never saw. The `+`, `-` and space prefix and the
 * indentation stay.
 */
const hunksOf = (patch: string): ReadonlyArray<string> => {
	const lines = patch
		.replace(/\n$/, "")
		.split("\n")
		.map((line) => oneLine(line.replace(/\r$/, "")));
	const first = lines.findIndex((line) => line.startsWith("@@"));
	return first === -1 ? (patch.length === 0 ? [] : lines) : lines.slice(first);
};

const REASON_TEXT = {
	unbound: "no integrity binding records what was verified",
	"no-commit-before": "no commit at or before the verification",
	"not-a-repository": "not in a git repository (or its history could not be read)",
} as const;

/** The highlighted row's preview, cut to `lines` rows: its header, then the patch or why there is none. */
const Preview = (props: {
	readonly id: string | undefined;
	readonly detail: string | undefined;
	readonly candidate: PickerCandidate | undefined;
	readonly preview: ChangeSince | undefined;
	readonly lines: number;
}): ReactElement => {
	const { candidate, preview } = props;
	const body = Math.max(1, props.lines - 1);
	// Memoised on the patch and the budget, so moving the highlight away and back does not re-render the diff.
	const doc = useMemo(() => {
		if (preview?._tag !== "diff") return undefined;
		const hunks = hunksOf(preview.patch);
		if (hunks.length === 0) return undefined;
		const budget = Math.max(1, body - 1);
		return [Doc.diffText(hunks.join("\n"), hunks.length > budget ? { cap: Math.max(1, budget - 1) } : {})];
	}, [preview, body]);
	const header =
		props.id === undefined ? null : (
			<Text wrap="truncate-end">
				<Styled token="emphasis">{oneLine(props.id)}</Styled>
				{props.detail === undefined ? null : <Styled token="muted">{`  ${oneLine(props.detail)}`}</Styled>}
			</Text>
		);
	let content: ReactElement;
	if (candidate === undefined) content = <Text> </Text>;
	else if (candidate.integrity !== "drifted") content = <Styled token="muted">not drifted</Styled>;
	else if (preview === undefined) content = <Styled token="muted">no preview</Styled>;
	else if (preview._tag === "no-baseline")
		content = <Styled token="muted">{`no baseline to compare: ${REASON_TEXT[preview.reason]}`}</Styled>;
	else
		content = (
			<Box flexDirection="column">
				<Styled token="muted">{`changed since ${oneLine(preview.baseline)}:`}</Styled>
				{doc === undefined ? <Styled token="muted">(no textual difference)</Styled> : <DocView doc={doc} />}
			</Box>
		);
	return (
		<Box flexDirection="column" flexGrow={1} overflow="hidden">
			{header}
			{content}
		</Box>
	);
};

/**
 * The verify picker screen: the sections list on the left (below on a narrow
 * terminal, the preview under it), driven by `MultiSelect`'s own reducer and
 * keys, and the highlighted row's preview beside it: the patch since its
 * verification was bound, why there is no baseline, or `not drifted`. Without
 * `pane` the list takes the screen and the highlighted row's detail sits under
 * it, as in the stock list; `footer` lines are pinned under the list either way.
 * Resolves the selected rows exactly as `MultiSelect.screen` does.
 */
export const PickerPreviewScreen = (
	props: PreviewScreenOptions & { readonly control: ScreenControl<ReadonlyArray<PickerRow>> },
): ReactElement => {
	const { sections, control, pane } = props;
	const glyphs = useGlyphs();
	const { columns, rows: height } = useTerminalSize();
	const items = useMemo(() => sections.flatMap((section) => section.items), [sections]);
	const listRows = useMemo<ReadonlyArray<ViewportRow>>(
		() =>
			sections.flatMap((section) => [
				{ _tag: "Header", label: section.title } as const,
				...section.items.map((item) => ({ _tag: "Item", key: item.key }) as const),
			]),
		[sections],
	);

	// The list needs two lines (the kit's view draws one fewer than it is given); the footer and the detail line use
	// what is left, the footer first, so a terminal too short for them draws the list alone.
	const room = Math.max(0, height - CHROME);
	const spare = Math.max(0, room - 2);
	const fitted = useMemo(
		() => fitFooter(props.footer, Math.min(footerLimit(height), spare)),
		[props.footer, height, spare],
	);
	const footer = fitted.drawn;
	const detailLines = !pane && spare - footer.length >= 1 ? 1 : 0;
	const space = Math.max(2, room - footer.length - detailLines);
	const wide = pane && columns >= SIDE_BY_SIDE;
	const stackedList = Math.max(1, Math.min(listRows.length, Math.floor(space / 2)));
	// A pane needs its header and one line of content; below that it is left out rather than overflow the terminal.
	const showPane = pane && (wide ? space >= 2 : space - stackedList >= 2);
	const listLines = showPane && !wide ? stackedList : space;
	const previewLines = wide ? space : space - listLines;
	const { onFooterShown } = props;
	useEffect(() => {
		onFooterShown?.(fitted.shown);
	}, [fitted.shown, onFooterShown]);
	const listWidth = wide ? Math.floor(columns * LIST_SHARE) : columns;

	// The handler steps from this ref, never from render state: one stdin read can carry several keys.
	const current = useRef<MultiSelectState<PickerRow> | undefined>(undefined);
	const [state, setState] = useState(() => {
		const initial = MultiSelect.init(sections, { height: listLines });
		current.current = initial;
		return initial;
	});
	useEffect(() => {
		const now = current.current;
		if (now === undefined || now.viewport.height === listLines) return;
		const resized = { ...now, viewport: Viewport.resize(now.viewport, listLines) };
		current.current = resized;
		setState(resized);
	}, [listLines]);
	useKeys(MultiSelect.keys, (action) => {
		const now = current.current;
		if (now === undefined) return;
		if (action === "cancel") {
			control.cancel("escape");
			return;
		}
		const next = MultiSelect.step(now, action);
		current.current = next;
		setState(next);
		if (action === "submit") control.resolve(MultiSelect.selected(next));
	});

	const on = glyphs.kind === "unicode" ? "◉" : "[x]";
	const off = glyphs.kind === "unicode" ? "◯" : "[ ]";
	const blank = " ".repeat(Fmt.width(glyphs.arrow));
	const ellipsis = { ellipsis: glyphs.ellipsis };
	const numberOf = new Map(items.map((item, index) => [item.key, index]));
	const renderRow = (row: ViewportRow, highlighted: boolean): ReactElement => {
		if (row._tag === "Header")
			return <Styled token="emphasis">{Fmt.truncate(oneLine(row.label), listWidth, ellipsis)}</Styled>;
		const index = numberOf.get(row.key) ?? -1;
		const label = oneLine(items[index]?.label ?? "");
		const text = Fmt.truncate(
			`${highlighted ? glyphs.arrow : blank} ${state.chosen.has(index) ? on : off} ${label}`,
			listWidth,
			ellipsis,
		);
		return highlighted ? <Styled token="accent">{text}</Styled> : <Text wrap="truncate-end">{text}</Text>;
	};

	const highlighted = items[state.viewport.cursor];
	const preview = showPane ? (
		<Preview
			id={highlighted?.value.id}
			detail={highlighted?.detail}
			candidate={highlighted === undefined ? undefined : props.candidates.get(highlighted.key)}
			preview={highlighted === undefined ? undefined : props.previews.get(highlighted.key)}
			lines={previewLines}
		/>
	) : detailLines === 0 ? null : highlighted?.detail === undefined ? (
		<Text> </Text>
	) : (
		<Styled token="muted">{Fmt.truncate(oneLine(highlighted.detail), columns, ellipsis)}</Styled>
	);
	return (
		<Box flexDirection="column">
			<Styled token="emphasis">{Fmt.truncate(oneLine(props.message), columns, ellipsis)}</Styled>
			<Box flexDirection={wide ? "row" : "column"}>
				<Box
					flexDirection="column"
					flexShrink={0}
					overflow="hidden"
					{...(wide ? { width: `${Math.round(LIST_SHARE * 100)}%`, marginRight: GAP } : {})}
				>
					<Viewport.View rows={listRows} state={state.viewport} renderRow={renderRow} reserved={height - listLines} />
				</Box>
				{pane ? preview : null}
			</Box>
			{pane ? null : preview}
			{footer.map((text, index) => (
				<Styled key={index} token="muted">
					{Fmt.truncate(oneLine(text), columns, ellipsis)}
				</Styled>
			))}
			<KeyHelp tables={[MultiSelect.keys]} />
		</Box>
	);
};

/**
 * The picker screen for `CliUi.run`, resolving with the selected rows (`[]`
 * when none are). Load this module through `CliUi.lazy` so React and Ink load
 * only when the screen mounts.
 */
export const previewScreen =
	(options: PreviewScreenOptions): Screen<ReadonlyArray<PickerRow>> =>
	(control) => <PickerPreviewScreen {...options} control={control} />;
