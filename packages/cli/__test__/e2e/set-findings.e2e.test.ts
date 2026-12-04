/**
 * @module-tag e2e
 */

// The findings of the set itself (a checkout whose bundles could not be resolved) are shown by every command that runs
// over the set (Z1): `sync` and `stale` count them toward their exit code, as `validate` does; `graph`, `query list`
// and `context` are listings and only print them. JSON carries them as `diagnostics` with no `bundle` field.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { setFindingScenario } from "./utils/escape.js";

interface Diagnostics {
	readonly diagnostics?: ReadonlyArray<{ readonly code: string; readonly bundle?: string; readonly message: string }>;
}

const expected = {
	malformed: 'the bundles of checkout "shared" were not resolved',
	nested: 'checkout "inner": its path goes through a link stored in checkout "shared"',
} as const;

describe("set-level findings on every set command", () => {
	for (const shape of ["malformed", "nested"] as const) {
		it.effect(
			`${shape}: sync and stale print the finding, carry it in JSON and exit non-zero; the own bundle is still synced`,
			() =>
				Effect.gen(function* () {
					const { sandbox, run } = yield* setFindingScenario(shape);
					const before = yield* Effect.promise(() => readFile(join(sandbox.cwd, "okf", "index.md"), "utf8"));
					const syncText = yield* run(["sync"]);
					assert.strictEqual(syncText.exitCode, 1, syncText.stderr);
					assert.include(syncText.stderr, "project (");
					assert.include(syncText.stderr, expected[shape]);
					// the healthy bundle was still regenerated
					assert.notStrictEqual(
						yield* Effect.promise(() => readFile(join(sandbox.cwd, "okf", "index.md"), "utf8")),
						before,
					);
					const syncJson = yield* run(["sync", "--format", "json"]);
					assert.strictEqual(syncJson.exitCode, 1, syncJson.stderr);
					const sync = JSON.parse(syncJson.stdout) as Diagnostics & { readonly exit_code: number };
					assert.strictEqual(sync.exit_code, 1);
					assert.strictEqual(sync.diagnostics?.length, 1);
					assert.strictEqual(sync.diagnostics?.[0]?.code, "bundle-config-invalid");
					assert.isUndefined(sync.diagnostics?.[0]?.bundle);
					assert.include(sync.diagnostics?.[0]?.message ?? "", expected[shape]);

					const staleText = yield* run(["stale"]);
					assert.strictEqual(staleText.exitCode, 1, staleText.stderr);
					assert.include(staleText.stdout, "project (");
					assert.include(staleText.stdout, expected[shape]);
					const staleJson = yield* run(["stale", "--format", "json"]);
					assert.strictEqual(staleJson.exitCode, 1, staleJson.stderr);
					const stale = JSON.parse(staleJson.stdout) as Diagnostics;
					assert.strictEqual(stale.diagnostics?.[0]?.code, "bundle-config-invalid");
					assert.isUndefined(stale.diagnostics?.[0]?.bundle);
				}),
			120_000,
		);

		it.effect(
			`${shape}: with bundle_config_invalid off, sync and stale exit 0 and print nothing extra`,
			() =>
				Effect.gen(function* () {
					const { run } = yield* setFindingScenario(shape, 'bundle_config_invalid = "off"');
					for (const args of [["sync"], ["stale"], ["sync", "--format", "json"], ["stale", "--format", "json"]]) {
						const result = yield* run(args);
						assert.strictEqual(result.exitCode, 0, `${args.join(" ")}: ${result.stderr}`);
						assert.notInclude(`${result.stdout}${result.stderr}`, expected[shape], args.join(" "));
						if (args.includes("json")) assert.isUndefined((JSON.parse(result.stdout) as Diagnostics).diagnostics);
					}
				}),
			120_000,
		);

		it.effect(
			`${shape}: graph, query list and context print the finding and keep exit 0`,
			() =>
				Effect.gen(function* () {
					const { run } = yield* setFindingScenario(shape);
					for (const args of [["graph"], ["query", "list"], ["context"]]) {
						const result = yield* run(args);
						assert.strictEqual(result.exitCode, 0, `${args.join(" ")}: ${result.stderr}`);
						assert.include(result.stdout, expected[shape], args.join(" "));
					}
					for (const args of [
						["graph", "--format", "json"],
						["query", "list", "--format", "json"],
						["context", "--format", "json"],
					]) {
						const result = yield* run(args);
						assert.strictEqual(result.exitCode, 0, `${args.join(" ")}: ${result.stderr}`);
						const envelope = JSON.parse(result.stdout) as Diagnostics;
						assert.strictEqual(envelope.diagnostics?.[0]?.code, "bundle-config-invalid", args.join(" "));
						assert.isUndefined(envelope.diagnostics?.[0]?.bundle, args.join(" "));
					}
					// naming the present bundle asks about it alone: nothing of the set is printed
					const named = yield* run(["stale", "--bundle", "okf"]);
					assert.strictEqual(named.exitCode, 0, named.stderr);
					assert.notInclude(named.stdout, expected[shape]);
				}),
			120_000,
		);
	}
});
