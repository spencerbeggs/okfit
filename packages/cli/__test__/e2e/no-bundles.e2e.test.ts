// A bundle set that holds no bundle says so (multi-bundle slice 2, P1), and one whose every bundle is not mounted
// keeps its `not mounted` lines. Spawns the built bin over knowledge repositories in temp directories.

import { rm } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeSandbox, writeSeedInto } from "./utils/fixtures.js";
import { runOkfit } from "./utils/okfit.js";
import { TestPlatform } from "./utils/platform.js";

const inSandbox = (seed: Record<string, string>, args: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const sandbox = yield* Effect.promise(() => makeSandbox());
		yield* Effect.promise(() => writeSeedInto(sandbox.cwd, seed));
		const result = yield* runOkfit(args, sandbox);
		yield* Effect.promise(() => rm(join(sandbox.cwd, ".."), { recursive: true, force: true }));
		return result;
	}).pipe(Effect.provide(TestPlatform));

/** `okfit init --knowledge-repo`'s root config, and nothing else: no `[bundle]`, no bundle directory. */
const EMPTY_KNOWLEDGE_REPO = { "okfit.toml": '[bundle_set]\ndiscover = ["*/okfit.toml"]\n' };
const NO_BUNDLES = 'no bundles: okfit.toml declares none and its discovery patterns "*/okfit.toml" match nothing';

/** A checkout that declares one bundle and has nothing mounted at its path. */
const NOT_MOUNTED_ONLY = {
	"okfit.toml": '[checkouts.shared]\nrepo = "acme/shared"\npath = "bundles/shared"\nbundles = ["aa"]\n',
};
const NOT_MOUNTED = "bundle aa (bundles/shared/aa): not mounted";

interface Envelope {
	readonly bundles: ReadonlyArray<{ readonly name: string; readonly state: string }>;
}

describe("a bundle set with no bundle at all", () => {
	for (const args of [["validate"], ["lint"], ["sync", "--dry-run"], ["stale"], ["query", "list"], ["context"]]) {
		it.effect(`okfit ${args.join(" ")} prints the line on stdout and exits 0`, () =>
			Effect.gen(function* () {
				const result = yield* inSandbox(EMPTY_KNOWLEDGE_REPO, args);
				assert.strictEqual(result.exitCode, 0, result.stderr);
				assert.include(result.stdout.split("\n"), NO_BUNDLES);
			}),
		);
	}

	it.effect("okfit graph prints it as a comment, so the output stays a graph", () =>
		Effect.gen(function* () {
			const mermaid = yield* inSandbox(EMPTY_KNOWLEDGE_REPO, ["graph"]);
			assert.strictEqual(mermaid.exitCode, 0, mermaid.stderr);
			assert.strictEqual(mermaid.stdout.trim(), `%% ${NO_BUNDLES}`);
			const dot = yield* inSandbox(EMPTY_KNOWLEDGE_REPO, ["graph", "--format", "dot"]);
			assert.strictEqual(dot.exitCode, 0, dot.stderr);
			assert.strictEqual(dot.stdout.trim(), `// ${NO_BUNDLES}`);
		}),
	);

	for (const args of [
		["validate"],
		["lint"],
		["sync", "--dry-run"],
		["stale"],
		["graph"],
		["query", "list"],
		["context"],
	]) {
		it.effect(`okfit ${args.join(" ")} --format json carries an empty bundles array and no note`, () =>
			Effect.gen(function* () {
				const result = yield* inSandbox(EMPTY_KNOWLEDGE_REPO, [...args, "--format", "json"]);
				assert.strictEqual(result.exitCode, 0, result.stderr);
				const envelope = JSON.parse(result.stdout) as Envelope;
				assert.deepStrictEqual(envelope.bundles, []);
				assert.notInclude(result.stdout, "no bundles");
			}),
		);
	}

	it.effect("names a set with an empty discovery list as one with no discovery patterns", () =>
		Effect.gen(function* () {
			const result = yield* inSandbox({ "okfit.toml": "[bundle_set]\ndiscover = []\n" }, ["validate"]);
			assert.strictEqual(result.exitCode, 0, result.stderr);
			assert.strictEqual(result.stdout.trim(), "no bundles: okfit.toml declares none and sets no discovery patterns");
		}),
	);

	for (const args of [
		["verify", "okf/index.md"],
		["query", "get", "x"],
		["mv", "a", "b"],
	]) {
		it.effect(`okfit ${args.join(" ")} is a usage error saying there is no bundle to resolve the target in`, () =>
			Effect.gen(function* () {
				const result = yield* inSandbox(EMPTY_KNOWLEDGE_REPO, args);
				assert.strictEqual(result.exitCode, 64);
				assert.include(result.stderr, "there is no bundle to resolve the target in");
				assert.include(result.stderr, NO_BUNDLES);
				assert.strictEqual(result.stdout, "");
			}),
		);
	}
});

describe("a bundle set whose every bundle is not mounted", () => {
	for (const args of [["validate"], ["lint"], ["stale"], ["graph"], ["query", "list"], ["context"]]) {
		for (const named of [[], ["--bundle", "aa"]]) {
			it.effect(`okfit ${[...args, ...named].join(" ")} lists it as not mounted and exits 0`, () =>
				Effect.gen(function* () {
					const result = yield* inSandbox(NOT_MOUNTED_ONLY, [...args, ...named]);
					assert.strictEqual(result.exitCode, 0, result.stderr);
					// `context` lists the bundles when it is not narrowed to one; narrowed, it prints the line.
					assert.include(result.stdout, args[0] === "context" && named.length === 0 ? "aa  not-mounted" : NOT_MOUNTED);
					assert.notInclude(result.stdout, "no bundles:");
				}),
			);
		}
	}

	it.effect("okfit sync --dry-run notes it on stderr, as it always has, and exits 0", () =>
		Effect.gen(function* () {
			const result = yield* inSandbox(NOT_MOUNTED_ONLY, ["sync", "--dry-run"]);
			assert.strictEqual(result.exitCode, 0, result.stderr);
			assert.include(result.stderr, NOT_MOUNTED);
			assert.notInclude(result.stdout, "no bundles:");
		}),
	);

	it.effect("--format json lists the bundle with its state", () =>
		Effect.gen(function* () {
			const result = yield* inSandbox(NOT_MOUNTED_ONLY, ["validate", "--format", "json"]);
			assert.strictEqual(result.exitCode, 0, result.stderr);
			const envelope = JSON.parse(result.stdout) as Envelope;
			assert.deepStrictEqual(
				envelope.bundles.map((b) => [b.name, b.state]),
				[["aa", "not-mounted"]],
			);
		}),
	);
});
