/** Thrown by a `Deadline` once its time is up; `decide` turns it into the too-complex refusal. */
export class DeadlineExceeded extends Error {}

/**
 * A check that throws `DeadlineExceeded` once the guard's time budget is spent. Every loop that grows with the input
 * calls it, so no command can keep the guard past the hook's timeout (which would let the call through).
 */
export type Deadline = () => void;

/** A deadline that never passes, for callers with no budget (the validate hook). */
export const noDeadline: Deadline = () => {};

/** A deadline that passes when `now()` is later than `at`. */
export const deadlineAt =
	(at: number, now: () => number): Deadline =>
	() => {
		if (now() > at) throw new DeadlineExceeded();
	};
