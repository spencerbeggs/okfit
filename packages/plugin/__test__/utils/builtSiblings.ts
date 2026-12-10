import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** The repository root, from this file's own location. */
export const ROOT: string = resolve(import.meta.dirname, "..", "..", "..", "..");

/** The hook under test, in the real repository. */
export const HOOK: string = join(ROOT, "lib", "test", "built-siblings.mjs");

/** What `import.meta.resolve` made of one specifier in the child: the resolved URL, or the error it threw. */
export type Probe = string | { readonly error: string; readonly code: string | undefined };

/** The child's program: resolve every specifier named in argv, print one JSON object of the answers. */
const PROBE_SOURCE = `
const out = {};
for (const specifier of process.argv.slice(1)) {
	try {
		out[specifier] = import.meta.resolve(specifier);
	} catch (error) {
		out[specifier] = { error: error.message, code: error.code };
	}
}
console.log(JSON.stringify(out));
`;

/**
 * Runs `source` (by default: resolve each specifier and print the answers as JSON) in a child that preloads `hook`
 * and nothing else. The env holds only `PATH`, as an e2e spawn's does, so a hook that read the repository root from
 * the environment would fail here.
 */
export const probe = (
	hook: string,
	specifiers: ReadonlyArray<string>,
	source: string = PROBE_SOURCE,
): Readonly<Record<string, Probe>> => {
	const run = spawnSync(
		process.execPath,
		["--import", pathToFileURL(hook).href, "--input-type=module", "-e", source, ...specifiers],
		{ cwd: dirname(hook), env: { PATH: process.env.PATH ?? "" }, encoding: "utf8" },
	);
	if (run.status !== 0) throw new Error(`the probe child exited ${run.status}: ${run.stderr}`);
	return JSON.parse(run.stdout) as Record<string, Probe>;
};

/** One file of a fake package: its path inside the package directory and its contents. */
export type FakeFiles = Readonly<Record<string, string>>;

/**
 * A fake repository holding a copy of the hook and the packages given: `packages/<directory>/<path>` per file, and
 * `<directory>/<path>` for the ones that sit directly under the root, as `plugin` does. The directory is the key, and
 * the package's name is whatever its `package.json` says, so the two can differ.
 */
export interface FakeRepo {
	/** The root, resolved through symlinks as Node reports a module's own location. */
	readonly root: string;
	readonly hook: string;
	/** The URL the hook should answer for a file inside `packages/<directory>/dist/prod/npm/pkg`. */
	readonly builtUrl: (directory: string, file: string) => string;
	/** The URL the hook should answer for a file inside `<directory>/dist/prod/npm/pkg`, a package under the root. */
	readonly builtUrlAtRoot: (directory: string, file: string) => string;
}

/** Builds a fake repository under the system temp directory; the caller removes `root`. */
export const makeFakeRepo = (
	packages: Readonly<Record<string, FakeFiles>>,
	rootPackages: Readonly<Record<string, FakeFiles>> = {},
): FakeRepo => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "okfit-built-siblings-")));
	const hook = join(root, "lib", "test", "built-siblings.mjs");
	mkdirSync(dirname(hook), { recursive: true });
	copyFileSync(HOOK, hook);
	const write = (directory: string, files: FakeFiles): void => {
		for (const [file, contents] of Object.entries(files)) {
			const path = join(directory, file);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, contents);
		}
	};
	for (const [directory, files] of Object.entries(packages)) write(join(root, "packages", directory), files);
	for (const [directory, files] of Object.entries(rootPackages)) write(join(root, directory), files);
	const built = (...parts: ReadonlyArray<string>): string => pathToFileURL(join(root, ...parts)).href;
	return {
		root,
		hook,
		builtUrl: (directory, file) => built("packages", directory, "dist", "prod", "npm", "pkg", file),
		builtUrlAtRoot: (directory, file) => built(directory, "dist", "prod", "npm", "pkg", file),
	};
};
