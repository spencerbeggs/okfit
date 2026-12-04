/**
 * @module-tag e2e
 */

// A local config file whose table names are prototype members (`__proto__`, `constructor`, ...) is ordinary data:
// the run ends with a finding or a typed config error (a name the name pattern refuses, such as `__proto__`), never a crash, exactly as when the project file holds them.

import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeSandbox, writeSeedInto } from "./utils/fixtures.js";
import { runOkfit } from "./utils/okfit.js";
import { TestPlatform } from "./utils/platform.js";
import { note } from "./utils/set.js";

const BASE = { "okf/index.md": "# Index\n", "okf/idea.md": note() };
const PROJECT = '[bundle]\npath = "okf"\n\n[checkouts.shared]\nrepo = "o/n"\npath = "shared"\n';
const NAMES = ["__proto__", "constructor", "toString", "hasOwnProperty"];
const SHAPES: ReadonlyArray<(name: string) => string> = [
	(n) => `["${n}"]\nk = "v"\n`,
	(n) => `[checkouts."${n}"]\nrepo = "o/n"\npath = "p"\n`,
	(n) => `[bundles."${n}"]\npath = "p"\n`,
	(n) => `[references."${n}"]\nrepo = "o/n"\n`,
	(n) => `[checkouts.shared."${n}"]\nk = "v"\n`,
];

const validateWith = (seed: Record<string, string>) =>
	Effect.gen(function* () {
		const sandbox = yield* Effect.promise(() => makeSandbox());
		yield* Effect.promise(() => writeSeedInto(sandbox.cwd, seed));
		return yield* runOkfit(["validate"], sandbox);
	}).pipe(Effect.provide(TestPlatform));

describe("prototype-member table names in the config files", () => {
	it.effect("validate never crashes on them, in the local file or the project file", () =>
		Effect.gen(function* () {
			for (const name of NAMES) {
				for (const shape of SHAPES) {
					for (const seed of [
						{ ...BASE, "okfit.toml": PROJECT, "okfit.local.toml": shape(name) },
						{ ...BASE, "okfit.toml": `${PROJECT}\n${shape(name)}` },
					]) {
						const result = yield* validateWith(seed);
						const where = `${name}: ${shape(name)}`;
						assert.notInclude(result.stderr, "TypeError", where);
						assert.notInclude(result.stderr, "ERR_INVALID_ARG_TYPE", where);
						// 3/64: a name the name pattern refuses (`__proto__`) is a refused config
						assert.include([0, 1, 3, 64], result.exitCode, `${where} exited ${result.exitCode}: ${result.stderr}`);
					}
				}
			}
		}),
	);

	for (const name of ["__proto__", "constructor", "prototype"]) {
		const table = `["${name}"]\npolluted = true\n`;
		const layouts: ReadonlyArray<readonly [string, Record<string, string>]> = [
			["the project file", { ...BASE, "okfit.toml": `${PROJECT}\n${table}` }],
			["the local file", { ...BASE, "okfit.toml": PROJECT, "okfit.local.toml": table }],
			["both files", { ...BASE, "okfit.toml": `${PROJECT}\n${table}`, "okfit.local.toml": table }],
		];
		for (const [where, seed] of layouts) {
			it.effect(`a top-level [${name}] table in ${where} warns as an unknown key and pollutes nothing`, () =>
				Effect.gen(function* () {
					const sandbox = yield* Effect.promise(() => makeSandbox());
					yield* Effect.promise(() => writeSeedInto(sandbox.cwd, seed));
					const validated = yield* runOkfit(["validate", "--format", "json"], sandbox);
					assert.notInclude(validated.stderr, "TypeError");
					assert.include([0, 1], validated.exitCode, validated.stderr);
					const envelope = JSON.parse(validated.stdout) as {
						diagnostics: ReadonlyArray<{ code: string; message: string }>;
					};
					assert.isTrue(
						envelope.diagnostics.some(
							(d) => d.code === "config-unknown-key" && d.message === `Unknown config key "${name}"`,
						),
						`${name} in ${where}: ${validated.stdout}`,
					);
					for (const args of [
						["context", "--format", "json"],
						["bundles", "--format", "json"],
					]) {
						const result = yield* runOkfit(args, sandbox);
						assert.notInclude(result.stderr, "TypeError", args.join(" "));
						assert.strictEqual(result.exitCode, 0, `${args.join(" ")}: ${result.stderr}`);
						const document = JSON.parse(result.stdout) as Record<string, unknown>;
						assert.isUndefined(document.polluted);
						assert.isFalse(Object.hasOwn(document, "polluted"));
					}
				}).pipe(Effect.provide(TestPlatform)),
			);
		}
	}

	for (const [label, table] of [
		["checkout", '[checkouts."__proto__"]\nrepo = "o/n"\npath = "p"\n'],
		["bundle", '[bundles."__proto__"]\npath = "p"\n'],
		["reference", '[references."__proto__"]\nrepo = "o/n"\n'],
	] as const) {
		it.effect(`a ${label} named __proto__ is still refused by the name pattern, in either file`, () =>
			Effect.gen(function* () {
				for (const seed of [
					{ ...BASE, "okfit.toml": `${PROJECT}\n${table}` },
					{ ...BASE, "okfit.toml": PROJECT, "okfit.local.toml": table },
				]) {
					const result = yield* validateWith(seed);
					assert.strictEqual(result.exitCode, 3, `${label}: ${result.stdout}${result.stderr}`);
					assert.notInclude(result.stderr, "TypeError");
				}
			}),
		);
	}
});
