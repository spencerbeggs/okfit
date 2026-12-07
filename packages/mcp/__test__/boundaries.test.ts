import { readFileSync, readdirSync } from "node:fs";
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

describe("@okfit/mcp telemetry boundaries", () => {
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

describe("@okfit/mcp e2e hermeticity", () => {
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
