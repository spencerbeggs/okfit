import { assert, describe, it } from "@effect/vitest";
import { Effect, Option, Runtime } from "effect";
import { assertWritable, writableOf } from "../../src/config/access.js";
import { BundleReadOnlyError } from "../../src/errors.js";
import { entryOf } from "../utils/entry.js";

describe("assertWritable", () => {
	it.effect("lets a read-write bundle through", () =>
		Effect.gen(function* () {
			yield* assertWritable(entryOf("/kb", "read-write"));
		}),
	);

	it.effect("refuses a read bundle from a checkout and names the checkout", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				assertWritable(entryOf("/co/kb", "read", { name: "kb", checkout: Option.some("company") })),
			);
			assert.strictEqual(error._tag, "BundleReadOnlyError");
			assert.strictEqual(error.bundle, "kb");
			assert.strictEqual(error.root, "/co/kb");
			assert.strictEqual(error.checkout, "company");
			assert.include(error.message, '"kb"');
			assert.include(error.message, "read-only in this repository");
			assert.include(error.message, '"company"');
		}),
	);

	it.effect("refuses a read bundle that is not from a checkout and names the key that declares its access", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(assertWritable(entryOf("/kb", "read", { name: "handbook" })));
			assert.isUndefined(error.checkout);
			assert.include(error.message, '"handbook"');
			assert.include(error.message, "read-only in this repository");
			assert.include(error.message, "[bundles.handbook]");
			assert.notInclude(error.message, "checkout");
		}),
	);

	it("carries exit 64, a refused request", () => {
		const error = new BundleReadOnlyError({ bundle: "kb", root: "/kb" });
		assert.strictEqual(Runtime.getErrorExitCode(error), 64);
	});
});

describe("writableOf", () => {
	it("splits a mixed list, keeping each side in order", () => {
		const a = entryOf("/a", "read-write", { name: "a" });
		const b = entryOf("/b", "read", { name: "b" });
		const c = entryOf("/c", "read-write", { name: "c" });
		const d = entryOf("/d", "read", { name: "d" });
		const split = writableOf([a, b, c, d]);
		assert.deepStrictEqual(
			split.writable.map((e) => e.name),
			["a", "c"],
		);
		assert.deepStrictEqual(
			split.skipped.map((e) => e.name),
			["b", "d"],
		);
	});

	it("is empty on both sides for an empty list", () => {
		assert.deepStrictEqual(writableOf([]), { writable: [], skipped: [] });
	});
});
