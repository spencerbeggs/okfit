import { Data } from "effect";

/**
 * Why a caller broke the fact graph's contract.
 *
 * @internal
 */
export type UsageReason =
	| "duplicate-name"
	| "nested-commit"
	| "get-inside-compute"
	| "foreign-node"
	| "disposed"
	| "removed"
	| "source-in-use";

/**
 * Thrown: the caller broke the contract. A defect of the program that uses the graph, never a failure to recover from.
 *
 * @internal
 */
export class FactGraphUsageError extends Data.TaggedError("FactGraphUsageError")<{
	readonly reason: UsageReason;
	readonly detail: string;
	/** `reason: detail`, so a defect that carries this error says what was misused when it is printed. */
	readonly message: string;
}> {}

/**
 * A fact whose compute function threw, or read a fact that had failed. Returned on the failure side of the `Result` a
 * fact read gives, never thrown at a caller.
 *
 * @internal
 */
export class FactFailure extends Data.TaggedError("FactFailure")<{
	/**
	 * The fact whose compute threw: the root, not the fact that was asked for. For a cycle it is the fact that closed
	 * the loop, which depends on where the read started. A family member is named by its family; `key` tells it apart.
	 */
	readonly fact: string;
	readonly key: string | undefined;
	/** What was thrown; for a cycle, a {@link FactCycle}. */
	readonly cause: unknown;
}> {}

/**
 * A fact that reads itself, directly or through other facts. The `cause` of the {@link FactFailure} of the fact that
 * closed the loop. Also the failure of a fact stopped by the recompute bound, with its own label as the whole path.
 *
 * Any two cycle failures compare equal, so the `fact` of the failure and the `path` here name a loop the fact was
 * found in, possibly an earlier one: they are diagnostic only.
 *
 * @internal
 */
export class FactCycle extends Data.TaggedError("FactCycle")<{
	/**
	 * Fact labels from the first repeated fact back to itself, e.g. `["a", "b", "a"]`. A family member is
	 * `name[key]`, e.g. `["m[1]", "m[2]", "m[1]"]`. Diagnostic only.
	 */
	readonly path: ReadonlyArray<string>;
}> {}
