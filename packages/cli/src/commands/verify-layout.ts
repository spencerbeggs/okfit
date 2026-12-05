/**
 * The one piece of the verify picker that the list screen (`verify-preview.tsx`) and the picker (`verify-picker.ts`)
 * both need, in a module of their own so the lazily loaded screen does not import the module that loads it.
 */

/** What a picker row stands for: a bundle (its place among the plan's `Ready` bundles) and a concept id of it. */
export interface PickerRow {
	readonly bundle: number;
	readonly id: string;
}
