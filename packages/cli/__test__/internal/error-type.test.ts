import { assert, describe, it } from "@effect/vitest";
import { Cause, Data } from "effect";
import { errorTypeOf } from "../../src/internal/error-type.js";

class Tagged extends Data.TaggedError("Tagged")<{ readonly path: string }> {}

describe("errorTypeOf", () => {
	it("is the tag of a typed tagged failure, never its message or fields", () => {
		assert.strictEqual(errorTypeOf(Cause.fail(new Tagged({ path: "/secret/path" }))), "Tagged");
	});

	it("is the tag of a tagged defect", () => {
		assert.strictEqual(errorTypeOf(Cause.die(new Tagged({ path: "/secret/path" }))), "Tagged");
	});

	it("is the name of an Error defect, never its message", () => {
		assert.strictEqual(errorTypeOf(Cause.die(new TypeError("a secret message"))), "TypeError");
		assert.strictEqual(errorTypeOf(Cause.die(new Error("boom"))), "Error");
	});

	it("is the fixed word for a failure or defect that is neither tagged nor an Error", () => {
		assert.strictEqual(errorTypeOf(Cause.die("a string with a secret")), "UnknownError");
		assert.strictEqual(errorTypeOf(Cause.fail({ message: "plain object" })), "UnknownError");
	});

	it("is undefined for an interrupt: it is not a failure", () => {
		assert.isUndefined(errorTypeOf(Cause.interrupt()));
	});
});
