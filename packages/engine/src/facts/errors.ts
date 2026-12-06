import { Data } from "effect";

/**
 * Why a caller broke the fact graph's contract.
 *
 * @internal
 */
export type UsageReason = "duplicate-name" | "nested-commit" | "get-inside-compute" | "foreign-node" | "disposed";

/**
 * Thrown: the caller broke the contract. A defect of the program that uses the graph, never a failure to recover from.
 *
 * @internal
 */
export class FactGraphUsageError extends Data.TaggedError("FactGraphUsageError")<{
	readonly reason: UsageReason;
	readonly detail: string;
}> {}

/**
 * A fact whose compute function failed, named by the fact and its family key. Returned on the failure side of the
 * `Result` a fact read gives, never thrown.
 *
 * @internal
 */
export class FactFailure extends Data.TaggedError("FactFailure")<{
	readonly fact: string;
	readonly key: string | undefined;
	readonly cause: unknown;
}> {}
