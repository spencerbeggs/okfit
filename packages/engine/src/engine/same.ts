import { Option } from "effect";

/**
 * Two options are the same when both are `None` or both hold the very same value. A source holds a value that is
 * replaced whole, never edited, so a new value is a change and a new wrapper around the old one is not.
 *
 * @internal
 */
export const sameOption = <A>(previous: Option.Option<A>, next: Option.Option<A>): boolean =>
	Option.isSome(previous) ? Option.isSome(next) && previous.value === next.value : Option.isNone(next);

/**
 * Two values are the same when they are the same object.
 *
 * @internal
 */
export const identical = <A>(previous: A, next: A): boolean => previous === next;
