import { join } from "node:path";
import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { readOptionalOrSkip } from "../../src/sync/write.js";
import { linkCases, linkFixture } from "../utils/linkFixture.js";

const platform = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

// Real links on a real disk: the answers are the ones the read gave before `AtomicFile.checkReadable` replaced
// `relativeWithin`. The dangling-inside rows are the ones the kit alone reads as an absent file.
describe("readOptionalOrSkip over a real directory", () => {
	for (const { name, relative, sync } of linkCases) {
		it.effect(`${name}: ${sync}`, () =>
			Effect.gen(function* () {
				const { root } = yield* linkFixture;
				const result = yield* Effect.result(readOptionalOrSkip(root, join(root, relative)));
				if (sync === "fails") {
					assert.strictEqual(result._tag, "Failure");
					return;
				}
				assert.strictEqual(result._tag, "Success");
				if (result._tag !== "Success") return;
				const read = result.success;
				if (sync === "symlink-escape") assert.deepStrictEqual(read, { skip: "symlink-escape" });
				else if (sync === "absent") assert.deepStrictEqual(read, { text: undefined, bom: "", newline: "\n" });
				else assert.deepStrictEqual(read, { text: "x", bom: "", newline: "\n" });
			}).pipe(Effect.provide(platform)),
		);
	}
});
