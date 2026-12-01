import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { InFlightRecord } from "../../src/submit/index.js";
import { withDir } from "../utils/git.js";

const entry = {
	topic: "fix-a",
	branch: "okf/fix-a",
	pr: Option.some(7),
	localCommit: "abc123",
	paths: ["kb/a.md"],
	submittedAt: "2026-12-01T00:00:00Z",
};

const run = <A, E>(body: (record: typeof InFlightRecord.Service) => Effect.Effect<A, E, never>) =>
	Effect.gen(function* () {
		const record = yield* InFlightRecord;
		return yield* body(record);
	}).pipe(Effect.provide(InFlightRecord.layer), Effect.provide(NodeServices.layer));

describe("InFlightRecord", () => {
	it.effect("reads a missing file as empty", () =>
		withDir("okfit-inflight-", (dir) =>
			run((r) => r.read(dir)).pipe(Effect.map((es) => assert.deepStrictEqual(es, []))),
		),
	);

	it.effect("round-trips entries and writes the versioned file", () =>
		withDir("okfit-inflight-", (dir) =>
			run((r) =>
				Effect.gen(function* () {
					yield* r.write(dir, [entry, { ...entry, topic: "b", pr: Option.none() }]);
					const back = yield* r.read(dir);
					assert.deepStrictEqual(back, [entry, { ...entry, topic: "b", pr: Option.none() }]);
					const raw = yield* Effect.promise(() =>
						import("node:fs/promises").then((m) => m.readFile(join(dir, "okfit-submit.json"), "utf8")),
					);
					assert.strictEqual((JSON.parse(raw) as { version: number }).version, 1);
				}),
			),
		),
	);

	it.effect("a file of another version fails naming the version", () =>
		withDir("okfit-inflight-", (dir) =>
			Effect.gen(function* () {
				yield* Effect.promise(() => writeFile(join(dir, "okfit-submit.json"), '{"version":2,"entries":[]}'));
				const error = yield* run((r) => r.read(dir)).pipe(Effect.flip);
				assert.strictEqual(error._tag, "InFlightRecordError");
				assert.include(error.message, "version 2");
			}),
		),
	);

	it.effect("a malformed file fails typed and never decodes partially", () =>
		withDir("okfit-inflight-", (dir) =>
			Effect.gen(function* () {
				for (const text of ["not json", '{"version":1,"entries":[{"topic":"x"}]}', '{"version":1}', "[]"]) {
					yield* Effect.promise(() => writeFile(join(dir, "okfit-submit.json"), text));
					const error = yield* run((r) => r.read(dir)).pipe(Effect.flip);
					assert.strictEqual(error._tag, "InFlightRecordError");
				}
			}),
		),
	);

	it.effect("never follows a link at the file, to read or to write", () =>
		withDir("okfit-inflight-", (dir) =>
			Effect.gen(function* () {
				const outside = join(dir, "outside");
				yield* Effect.promise(async () => {
					await mkdir(join(dir, "git"));
					await writeFile(outside, '{"version":1,"entries":[]}');
					await symlink(outside, join(dir, "git", "okfit-submit.json"));
				});
				const gitDir = join(dir, "git");
				const readError = yield* run((r) => r.read(gitDir)).pipe(Effect.flip);
				assert.strictEqual(readError._tag, "InFlightRecordError");
				const writeError = yield* run((r) => r.write(gitDir, [entry])).pipe(Effect.flip);
				assert.strictEqual(writeError._tag, "InFlightRecordError");
				const after = yield* Effect.promise(() => import("node:fs/promises").then((m) => m.readFile(outside, "utf8")));
				assert.strictEqual(after, '{"version":1,"entries":[]}');
			}),
		),
	);
});
