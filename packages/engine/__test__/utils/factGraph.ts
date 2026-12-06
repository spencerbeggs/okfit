import { assert } from "@effect/vitest";
import type { Result } from "effect";
import type { FactFailure } from "../../src/facts/errors.js";

/** Unwraps a fact read that must have succeeded; a failure fails the test with the failure's fact name and cause. */
export const ok = <A>(result: Result.Result<A, FactFailure>): A => {
	if (result._tag === "Failure") {
		assert.fail(`expected a success, got a failure of ${result.failure.fact}: ${String(result.failure.cause)}`);
	}
	return result.success;
};
