// A local config file whose table names are prototype members (`__proto__`, `constructor`, ...) is ordinary data:
// the run ends with a finding or a typed config error (a reserved name is exit 64), never a crash, exactly as when the project file holds them.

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
						// 64: a reserved name (`constructor`, `prototype`, `__proto__`) in a name-keyed table is a refused config
						assert.include([0, 1, 3, 64], result.exitCode, `${where} exited ${result.exitCode}: ${result.stderr}`);
					}
				}
			}
		}),
	);
});
