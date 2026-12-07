import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { SourceBoundary } from "@effected/workspaces/testing";
import { Effect } from "effect";

const SRC_ROOT = join(import.meta.dirname, "..", "src");

/** `telemetry.ts` is the one file of this package that may import the exporter. */
const EXPORTER_RULE = { forbidImports: ["effect/observability"] };

/** Where `telemetry.ts` can be named from this package's folders: here, one folder up and two up. */
const TELEMETRY_SPECIFIERS = ["./telemetry.js", "../telemetry.js", "../../telemetry.js"];

/** `telemetry.ts` is loaded by a dynamic import from `main.ts` only: no file imports it statically. */
const STATIC_TELEMETRY_RULE = { forbidImports: TELEMETRY_SPECIFIERS, forms: ["static"] } as const;

/** The inverse: a dynamic `import("./telemetry.js")` is allowed in `main.ts` and nowhere else. */
const DYNAMIC_TELEMETRY_RULE = { forbidImports: TELEMETRY_SPECIFIERS, forms: ["dynamic"] } as const;

describe("src boundaries (K-9, K-39)", () => {
	// `@effected/workspaces/testing`'s `SourceBoundary` replaces this
	// package's own hand-rolled comment-stripping scanner (`findAppImportNames`/
	// `stripComments`, now deleted). Two rules in one scan, since this
	// package -- unlike `@okfit/engine`, which legitimately imports
	// `AppConfig` from `@effected/app` -- imports NOTHING from that module at
	// all (config discovery moved to `@okfit/engine`): a blanket
	// `{ forbidImports: ["@effected/app"] }` is available here and is
	// strictly stronger than K-9's original "these three names" rule.
	// `version.ts` needs no `allow` entry: SourceBoundary's `process` rule
	// exempts `process.env.__PACKAGE_VERSION__` unconditionally.
	it.effect("process is read only on the K-39 allowlist, and nothing imports @effected/app (K-9)", () =>
		Effect.gen(function* () {
			const fixtureFailures = SourceBoundary.verifyFixtures();
			assert.deepStrictEqual(fixtureFailures, []);
			const scan = yield* SourceBoundary.scan({
				root: SRC_ROOT,
				rules: [
					"process",
					"node:process",
					{ forbidImports: ["@effected/app"] },
					// The bundler-substituted version token is confined to version.ts.
					{ forbidTokens: ["process.env.__PACKAGE_VERSION__"] },
				],
				allow: ["bin.ts", "main.ts", "commands/**"],
				allowRules: { forbidTokens: ["version.ts"] },
			});
			// Non-vacuity: an empty `root` glob or a typo'd path would
			// otherwise report a spotless boundary because nothing was
			// scanned at all.
			assert.isAbove(scan.files.length, 0);
			assert.deepStrictEqual(scan.violations, []);
		}).pipe(Effect.provide(NodeServices.layer)),
	);

	// A positive control, kept as a plain assertion over the raw scanner
	// (no filesystem): proves the scan discriminates a real allowlisted vs.
	// non-allowlisted `process` read rather than passing vacuously.
	it("SourceBoundary.check flags process outside the allowlist and spares the allowlisted forms", () => {
		const offending = SourceBoundary.check("render/human.ts", "export const x = process.argv;", ["process"]);
		assert.isAbove(offending.length, 0);
		const allowed = SourceBoundary.check(
			"version.ts",
			'export const CLI_VERSION = process.env.__PACKAGE_VERSION__ ?? "0.0.0";',
			["process"],
		);
		assert.deepStrictEqual(allowed, []);
	});

	// A positive control for the `"node:process"` rule: the `"process"` rule
	// alone misses a named/default/namespace import of the `node:process`
	// specifier (review finding I2), so this proves the second rule catches
	// what the first one does not.
	it("SourceBoundary.check flags a node:process import outside the allowlist", () => {
		const offending = SourceBoundary.check("render/human.ts", 'import { stdout } from "node:process";', [
			"node:process",
		]);
		assert.isAbove(offending.length, 0);
	});

	// Pins that every K-39-allowlisted relative path still names a real
	// file: a renamed or removed `bin.ts`/`main.ts`
	// should fail loudly here rather than silently narrowing what the
	// allowlist ever exempts.
	it("every K-39-allowlisted relative path still names a real file", () => {
		for (const allowed of ["bin.ts", "main.ts"]) {
			assert.ok(existsSync(join(SRC_ROOT, allowed)), `expected ${allowed} to exist under src/`);
		}
		assert.ok(
			readdirSync(join(SRC_ROOT, "commands")).some((file) => file.endsWith(".ts")),
			"expected at least one file under commands/",
		);
	});

	// The exporter is confined to `telemetry.ts`, and `telemetry.ts` is never imported statically, so a run that asks
	// for no export never loads it. Both are `forbidImports` rules: a token rule never matches inside a string.
	it.effect("effect/observability is imported only by telemetry.ts", () =>
		Effect.gen(function* () {
			const scan = yield* SourceBoundary.scan({
				root: SRC_ROOT,
				rules: [EXPORTER_RULE],
				allowRules: { forbidImports: ["telemetry.ts"] },
			});
			assert.isAbove(scan.files.length, 0);
			assert.deepStrictEqual(scan.violations, []);
			// Non-vacuity: the file the exemption names exists and does import the exporter.
			const telemetry = readFileSync(join(SRC_ROOT, "telemetry.ts"), "utf8");
			assert.isAbove(SourceBoundary.check("telemetry.ts", telemetry, [EXPORTER_RULE]).length, 0);
		}).pipe(Effect.provide(NodeServices.layer)),
	);

	it("the exporter rule flags the module and its subpaths, and spares the rest of effect", () => {
		for (const source of [
			'import { Otlp } from "effect/observability";',
			'import * as Otlp from "effect/observability/Otlp";',
			'const m = await import("effect/observability");',
		]) {
			assert.isAbove(SourceBoundary.check("render/human.ts", source, [EXPORTER_RULE]).length, 0, source);
		}
		assert.lengthOf(SourceBoundary.check("a.ts", 'import { FetchHttpClient } from "effect/http";', [EXPORTER_RULE]), 0);
	});

	// Two scans, because `allowRules` waives a key for every `{ forbidImports }` rule at once: no file imports
	// `./telemetry.js` statically, `main.ts` included, and no file but `main.ts` imports it dynamically. The waived
	// offences of the second scan are the dynamic imports `main.ts` makes, so `main.ts` loads it exactly once.
	it.effect("no file imports ./telemetry.js statically, and main.ts loads it with exactly one dynamic import", () =>
		Effect.gen(function* () {
			const statics = yield* SourceBoundary.scan({ root: SRC_ROOT, rules: [STATIC_TELEMETRY_RULE] });
			assert.isAbove(statics.files.length, 0);
			assert.deepStrictEqual(statics.violations, []);
			const dynamics = yield* SourceBoundary.scan({
				root: SRC_ROOT,
				rules: [DYNAMIC_TELEMETRY_RULE],
				allowRules: { forbidImports: ["main.ts"] },
			});
			assert.isAbove(dynamics.files.length, 0);
			assert.deepStrictEqual(dynamics.violations, []);
			assert.deepStrictEqual(
				dynamics.waived.map((offence) => offence.file),
				["main.ts"],
			);
		}).pipe(Effect.provide(NodeServices.layer)),
	);

	it("each rule flags its own form of ./telemetry.js and spares the other", () => {
		const flagged = (source: string, rule: typeof STATIC_TELEMETRY_RULE | typeof DYNAMIC_TELEMETRY_RULE): number =>
			SourceBoundary.check("commands/x.ts", source, [rule]).length;
		for (const source of [
			'import { layer } from "./telemetry.js";',
			'import * as Telemetry from "./telemetry.js";',
			'import "./telemetry.js";',
			'export { layer } from "./telemetry.js";',
			'import { layer } from "../telemetry.js";',
			'import { layer } from "../../telemetry.js";',
			// A named-import list that wraps over several lines, the form a formatter produces for a long list.
			'import {\n\tlayer,\n\tother,\n} from "./telemetry.js";',
		]) {
			assert.isAbove(flagged(source, STATIC_TELEMETRY_RULE), 0, source);
			assert.strictEqual(flagged(source, DYNAMIC_TELEMETRY_RULE), 0, source);
		}
		const dynamic = 'Effect.promise(() => import("./telemetry.js"))';
		assert.isAbove(flagged(dynamic, DYNAMIC_TELEMETRY_RULE), 0);
		assert.strictEqual(flagged(dynamic, STATIC_TELEMETRY_RULE), 0);
		// A comment names neither, and a neighbouring file name is not the module.
		assert.strictEqual(flagged('// import { layer } from "./telemetry.js";', STATIC_TELEMETRY_RULE), 0);
		assert.strictEqual(flagged('import { x } from "./telemetry-other.js";', STATIC_TELEMETRY_RULE), 0);
	});
});

describe("@okfit/cli e2e hermeticity", () => {
	// The e2e spawn helpers hand the child an explicit `env` and nothing else, which is what keeps an `OTEL_*` or
	// `OKFIT_TRACE_LEVEL` exported in a developer's shell out of every run. `extendEnv` would merge the parent's
	// environment back in, so no e2e file may set it (comments, which explain the rule, are stripped first).
	it("no e2e file sets extendEnv", () => {
		const root = join(import.meta.dirname, "e2e");
		const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) => /\.(?:ts|mjs)$/.test(file));
		assert.isAbove(files.length, 0);
		for (const file of files) {
			const code = SourceBoundary.stripComments(readFileSync(join(root, file), "utf8"));
			assert.notMatch(code, /\bextendEnv\b/, `${file} sets extendEnv`);
		}
	});
});
