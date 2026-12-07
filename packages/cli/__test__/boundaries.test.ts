import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { SourceBoundary } from "@effected/workspaces/testing";
import { Effect } from "effect";

const SRC_ROOT = join(import.meta.dirname, "..", "src");

/** `telemetry.ts` is the one file of this package that may import the exporter. */
const EXPORTER_RULE = { forbidImports: ["effect/observability"] };

/** `telemetry.ts` is loaded by a dynamic import from `main.ts` only: no static import of it anywhere. */
const TELEMETRY_RULE = { forbidImports: ["./telemetry.js", "../telemetry.js", "../../telemetry.js"] };

/** The `import("./telemetry.js")` calls in `text`: the dynamic form, which `forbidImports` flags like a static one. */
const dynamicTelemetryImports = (text: string): number =>
	text.match(/\bimport\(\s*["']\.\/telemetry\.js["']\s*\)/g)?.length ?? 0;

/**
 * A static import of `telemetry.js` in `text` (comments already stripped), from this folder or a nested one (`./`, `../`):
 * any `from "./telemetry.js"` clause, on one line or after a multi-line named-import list, and the side-effect
 * `import "./telemetry.js"`. The dynamic `import("./telemetry.js")` has a parenthesis between `import` and the
 * specifier, so neither alternative matches it.
 */
const staticTelemetryImport = (text: string): boolean =>
	/\bfrom\s*["'](?:\.{1,2}\/)+telemetry\.js["']|\bimport\s*["'](?:\.{1,2}\/)+telemetry\.js["']/.test(text);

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

	// `forbidImports` also flags the dynamic `import("./telemetry.js")`, so `main.ts` is exempt from the rule and its own
	// text is held separately: no static form, exactly one dynamic call.
	it.effect("no file imports ./telemetry.js statically, and main.ts loads it with exactly one dynamic import", () =>
		Effect.gen(function* () {
			const scan = yield* SourceBoundary.scan({
				root: SRC_ROOT,
				rules: [TELEMETRY_RULE],
				allowRules: { forbidImports: ["main.ts"] },
			});
			assert.isAbove(scan.files.length, 0);
			assert.deepStrictEqual(scan.violations, []);
			const main = SourceBoundary.stripComments(readFileSync(join(SRC_ROOT, "main.ts"), "utf8"));
			assert.isFalse(staticTelemetryImport(main));
			assert.strictEqual(dynamicTelemetryImports(main), 1);
		}).pipe(Effect.provide(NodeServices.layer)),
	);

	it("the telemetry rule flags every static form of ./telemetry.js, and the dynamic form is told apart", () => {
		for (const source of [
			'import { layer } from "./telemetry.js";',
			'import * as Telemetry from "./telemetry.js";',
			'import "./telemetry.js";',
			'export { layer } from "./telemetry.js";',
			'import { layer } from "../telemetry.js";',
			'import { layer } from "../../telemetry.js";',
		]) {
			assert.isAbove(SourceBoundary.check("commands/x.ts", source, [TELEMETRY_RULE]).length, 0, source);
			assert.isTrue(staticTelemetryImport(source), source);
			assert.strictEqual(dynamicTelemetryImports(source), 0, source);
		}
		// A named-import list that wraps over several lines, the form a formatter produces for a long list.
		const multiLine = 'import {\n\tlayer,\n\tother,\n} from "./telemetry.js";';
		assert.isTrue(staticTelemetryImport(multiLine));
		assert.isTrue(staticTelemetryImport('export {\n\tlayer,\n} from "./telemetry.js";'));
		assert.isFalse(staticTelemetryImport(SourceBoundary.stripComments('// import { layer } from "./telemetry.js";')));
		const dynamic = 'Effect.promise(() => import("./telemetry.js"))';
		assert.strictEqual(dynamicTelemetryImports(dynamic), 1);
		assert.isFalse(staticTelemetryImport(`const telemetry = ${dynamic};`));
		assert.lengthOf(SourceBoundary.check("a.ts", 'import { x } from "./telemetry-other.js";', [TELEMETRY_RULE]), 0);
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
