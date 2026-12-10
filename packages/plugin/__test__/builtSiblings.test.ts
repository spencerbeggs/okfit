import { rmSync } from "node:fs";
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import type { FakeRepo, Probe } from "./utils/builtSiblings.js";
import { makeFakeRepo, probe } from "./utils/builtSiblings.js";

/** A built package's manifest: `exports` as given. */
const manifest = (name: string, exports: unknown): string => JSON.stringify({ name, type: "module", exports });

/** A source package directory: the manifest a workspace package has, whose exports name TypeScript. */
const source = (name: string): string => JSON.stringify({ name, exports: { ".": "./src/index.ts" } });

const BUILT = "dist/prod/npm/pkg";

/** The error a probe recorded, or a failure when it resolved. */
const errorOf = (answer: Probe | undefined): { readonly error: string; readonly code: string | undefined } => {
	if (answer === undefined || typeof answer === "string") return assert.fail(`expected an error, got ${answer}`);
	return answer;
};

describe("lib/test/built-siblings.mjs maps @okfit/* imports to the built packages", () => {
	let repo: FakeRepo;

	beforeAll(() => {
		repo = makeFakeRepo(
			{
				// A conditions object with `types`, `import` and `default`, a subpath and `./package.json`, as the build writes.
				alpha: {
					"package.json": source("@okfit/alpha"),
					[`${BUILT}/package.json`]: manifest("@okfit/alpha", {
						".": { types: "./index.d.ts", import: "./index.js", default: "./index.cjs" },
						"./extra": "./extra.js",
						"./package.json": "./package.json",
						"./declared-only": "./gone.js",
					}),
					[`${BUILT}/index.js`]: "export {};\n",
					[`${BUILT}/extra.js`]: "export {};\n",
				},
				// Only a `default` condition.
				gamma: {
					"package.json": source("@okfit/gamma"),
					[`${BUILT}/package.json`]: manifest("@okfit/gamma", { ".": { default: "./main.js" } }),
					[`${BUILT}/main.js`]: "export {};\n",
				},
				// Built like gamma; the caching test deletes its build.
				delta: {
					"package.json": source("@okfit/delta"),
					[`${BUILT}/package.json`]: manifest("@okfit/delta", { ".": { default: "./main.js" } }),
					[`${BUILT}/main.js`]: "export {};\n",
				},
				// A package of the workspace that was never built.
				beta: { "package.json": source("@okfit/beta") },
				// The directory is not the name: `@okfit/pnpm-plugin-okfit` sits in `packages/pnpm-plugin`.
				"short-dir": {
					"package.json": source("@okfit/long-name"),
					[`${BUILT}/package.json`]: manifest("@okfit/long-name", { ".": { default: "./main.js" } }),
					[`${BUILT}/main.js`]: "export {};\n",
				},
				// A directory that is named for another package: the specifier `@okfit/short-dir` must not reach it.
				// Built, so that a hook that mapped by directory name would resolve it instead of falling through.
				decoy: {
					"package.json": source("@okfit/decoy-name"),
					[`${BUILT}/package.json`]: manifest("@okfit/decoy-name", { ".": { default: "./main.js" } }),
					[`${BUILT}/main.js`]: "export {};\n",
				},
			},
			{
				// A package directly under the root, as `@okfit/ai-plugins` is in `plugin`.
				"root-dir": {
					"package.json": source("@okfit/at-root"),
					[`${BUILT}/package.json`]: manifest("@okfit/at-root", { ".": { default: "./main.js" } }),
					[`${BUILT}/main.js`]: "export {};\n",
				},
			},
		);
	});

	afterAll(() => {
		rmSync(repo.root, { recursive: true, force: true });
	});

	it("resolves a package to its built entry, preferring the import condition", () => {
		const answers = probe(repo.hook, ["@okfit/alpha"]);
		assert.strictEqual(answers["@okfit/alpha"], repo.builtUrl("alpha", "index.js"));
	});

	it("resolves a subpath and ./package.json through the built exports", () => {
		const answers = probe(repo.hook, ["@okfit/alpha/extra", "@okfit/alpha/package.json"]);
		assert.strictEqual(answers["@okfit/alpha/extra"], repo.builtUrl("alpha", "extra.js"));
		assert.strictEqual(answers["@okfit/alpha/package.json"], repo.builtUrl("alpha", "package.json"));
	});

	it("falls back to the default condition when there is no import condition", () => {
		assert.strictEqual(probe(repo.hook, ["@okfit/gamma"])["@okfit/gamma"], repo.builtUrl("gamma", "main.js"));
	});

	it("throws, naming the specifier, for a subpath the built package does not export", () => {
		const { error } = errorOf(probe(repo.hook, ["@okfit/alpha/nope"])["@okfit/alpha/nope"]);
		assert.include(error, '"@okfit/alpha/nope"');
		assert.include(error, "./nope");
	});

	it("throws the build-first message for a package with no build", () => {
		const { error } = errorOf(probe(repo.hook, ["@okfit/beta"])["@okfit/beta"]);
		assert.include(error, '"@okfit/beta"');
		assert.include(error, "Build it first");
		assert.include(error, "--filter=@okfit/beta");
	});

	it("throws the build-first message when an exported file is missing from the build", () => {
		const { error } = errorOf(probe(repo.hook, ["@okfit/alpha/declared-only"])["@okfit/alpha/declared-only"]);
		assert.include(error, '"@okfit/alpha/declared-only"');
		assert.include(error, "Build it first");
	});

	it("never falls back to source when the build is missing", () => {
		const answer = probe(repo.hook, ["@okfit/beta"])["@okfit/beta"];
		assert.notInclude(typeof answer === "string" ? answer : "", "/src/");
		assert.isObject(answer);
	});

	it("caches what it resolved: a second import of a specifier does not read the build again", () => {
		const answers = probe(
			repo.hook,
			[],
			`
import { rmSync } from "node:fs";
import { join } from "node:path";
const first = import.meta.resolve("@okfit/delta");
// The child runs in <root>/lib/test. With the build gone, a hook that read it again would throw the build-first error.
rmSync(join(process.cwd(), "..", "..", "packages", "delta", "dist"), { recursive: true });
console.log(JSON.stringify({ first, second: import.meta.resolve("@okfit/delta") }));
`,
		);
		assert.strictEqual(answers.first, repo.builtUrl("delta", "main.js"));
		assert.strictEqual(answers.second, answers.first);
	});

	it("finds a package by its name, not by the name of its directory", () => {
		const answers = probe(repo.hook, ["@okfit/long-name"]);
		assert.strictEqual(answers["@okfit/long-name"], repo.builtUrl("short-dir", "main.js"));
	});

	it("finds a package that sits directly under the root", () => {
		const answers = probe(repo.hook, ["@okfit/at-root"]);
		assert.strictEqual(answers["@okfit/at-root"], repo.builtUrlAtRoot("root-dir", "main.js"));
	});

	it("does not map a directory name that is not a package name", () => {
		// `packages/short-dir` and `packages/decoy` exist, but no package is named `@okfit/short-dir` or `@okfit/decoy`.
		for (const specifier of ["@okfit/short-dir", "@okfit/decoy", "@okfit/root-dir"]) {
			const { error, code } = errorOf(probe(repo.hook, [specifier])[specifier]);
			assert.strictEqual(code, "ERR_MODULE_NOT_FOUND", specifier);
			assert.notInclude(error, "Build it first", specifier);
		}
	});

	it("leaves a name that is not a package of this workspace to the default resolution", () => {
		const { error, code } = errorOf(probe(repo.hook, ["@okfit/not-here"])["@okfit/not-here"]);
		assert.strictEqual(code, "ERR_MODULE_NOT_FOUND");
		assert.notInclude(error, "Build it first");
	});

	it("leaves every other specifier alone", () => {
		const answers = probe(repo.hook, ["node:path", "@okfitx/alpha", "./relative.js"]);
		assert.strictEqual(answers["node:path"], "node:path");
		// A scope that only starts like ours is not ours: the default resolution reports it missing.
		assert.strictEqual(errorOf(answers["@okfitx/alpha"]).code, "ERR_MODULE_NOT_FOUND");
		assert.strictEqual(typeof answers["./relative.js"], "string");
	});
});
