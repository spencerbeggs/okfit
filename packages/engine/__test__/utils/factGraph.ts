import { assert } from "@effect/vitest";
import type { Result } from "effect";
import type { FactFailure } from "../../src/facts/errors.js";
import { FactGraphUsageError } from "../../src/facts/errors.js";

/** Unwraps a fact read that must have succeeded; a failure fails the test with the failure's fact name and cause. */
export const ok = <A>(result: Result.Result<A, FactFailure>): A => {
	if (result._tag === "Failure") {
		assert.fail(`expected a success, got a failure of ${result.failure.fact}: ${String(result.failure.cause)}`);
	}
	return result.success;
};

/** Unwraps a fact read that must have failed; a success fails the test. */
export const failed = <A>(result: Result.Result<A, FactFailure>): FactFailure => {
	if (result._tag === "Success") {
		assert.fail(`expected a failure, got the success ${String(result.success)}`);
	}
	return result.failure;
};

/** The reason of the `FactGraphUsageError` that `run` throws; any other outcome fails the test. */
export const usageReason = (run: () => unknown): string => {
	try {
		run();
	} catch (error) {
		if (error instanceof FactGraphUsageError) return error.reason;
		throw error;
	}
	return assert.fail("expected a FactGraphUsageError");
};

/** The reason of the `FactGraphUsageError` a fact failed with; any other cause fails the test. */
export const failureUsageReason = (failure: FactFailure): string => {
	if (failure.cause instanceof FactGraphUsageError) return failure.cause.reason;
	return assert.fail(`expected a FactGraphUsageError cause, got ${String(failure.cause)}`);
};
