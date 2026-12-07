import { Cause } from "effect";

/**
 * The `error.type` a failed run span records: the tag of a tagged error, else the `name` of an `Error`, else the fixed
 * word `"UnknownError"`. Never a message, so no path, value or document text reaches a span. A cause made of
 * interruptions only has no type: an interrupt is not a failure.
 */
export const errorTypeOf = (cause: Cause.Cause<unknown>): string | undefined => {
	if (Cause.hasInterruptsOnly(cause)) {
		return undefined;
	}
	const error = Cause.squash(cause);
	if (typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string") {
		return error._tag;
	}
	return error instanceof Error ? error.name : "UnknownError";
};
