/**
 * The two pieces of the verify picker that the list screen (`verify-preview.tsx`) and the picker (`verify-picker.ts`)
 * both need, in a module of their own so the lazily loaded screen does not import the module that loads it.
 */

/** What a picker row stands for: a bundle (its place among the plan's `Ready` bundles) and a concept id of it. */
export interface PickerRow {
	readonly bundle: number;
	readonly id: string;
}

/**
 * How many of a footer's `total` entries the kit's `MultiSelect` draws when `useTerminalSize` reports `rows` rows (one
 * fewer than the terminal has). The kit gives the
 * footer a quarter of the rows, one line at least, and a footer that does not fit gives up its last line to a count of
 * what it left out: all but one of the allowed lines are drawn (none when only one is allowed).
 */
export const footerLinesShown = (total: number, rows: number): number => {
	const allowed = Math.max(1, Math.floor(rows / 4));
	return total <= allowed ? total : allowed - 1;
};
