import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Scope } from "effect";
import { Effect } from "effect";
import { acquireTempDir } from "./tempDir.js";

/** `__test__/fixtures/project`, resolved relative to this file rather than `process.cwd()`. */
const FIXTURE_ROOT = fileURLToPath(new URL("../fixtures/project", import.meta.url));

/**
 * Copies `__test__/fixtures/project` into a fresh, `realpath`-resolved temp
 * directory (`acquireTempDir`) and removes it in a scope finalizer. The
 * fixture's `index.md` declares `okf_version: "0.2"`, so every session over
 * it publishes the OKF 0.3 migration report (#489); a test that is about
 * something else passes `okfVersion: "0.3"` to get a bundle that reads as
 * current and publishes no `migrate` diagnostic.
 *
 * @public
 */
export const copyFixtureProject = (
	options: { readonly okfVersion?: "0.2" | "0.3" } = {},
): Effect.Effect<{ readonly root: string }, never, Scope.Scope> =>
	Effect.gen(function* () {
		const root = yield* acquireTempDir("okfit-lsp-");
		yield* Effect.promise(async () => {
			await cp(FIXTURE_ROOT, root, { recursive: true });
			if (options.okfVersion === "0.3") {
				const index = join(root, "okf", "index.md");
				await writeFile(
					index,
					(await readFile(index, "utf8")).replace('okf_version: "0.2"', 'okf_version: "0.3"'),
					"utf8",
				);
			}
		});
		return { root };
	});
