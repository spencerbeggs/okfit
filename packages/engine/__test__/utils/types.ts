/** `true` when `A` and `B` are the same type, not merely assignable to each other. */
export type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

/** Compiles only when `T` is `true`: a type-level assertion, with nothing to run. */
export const assertTrue = <_T extends true>(): void => undefined;

/** Compiles only when `T` is `false`: the control of an {@link assertTrue} that says two types are the same. */
export const assertFalse = <_T extends false>(): void => undefined;
