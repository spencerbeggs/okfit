// A test-only `node --import` preload for the e2e suites: it makes a spawned child load the BUILT workspace siblings.
//
// A built bin (`packages/cli/dist/prod/npm/pkg/bin/okfit.js`) imports `@okfit/engine`, `@okfit/core` and the rest by
// bare specifier, and in this workspace those resolve through `packages/<pkg>/node_modules/@okfit/*` links to each
// sibling's SOURCE directory, whose `exports` name `./src/index.ts`. That needs a TypeScript loader in every child,
// and it runs source where a user runs the build. This hook maps `@okfit/<name>[/<subpath>]` to the file named by the
// `exports` of `<package directory>/dist/prod/npm/pkg/package.json` instead, so the child needs no loader.
//
// A package is found by its `name`, not by its directory name: `@okfit/pnpm-plugin-okfit` is in `packages/pnpm-plugin`
// and `@okfit/ai-plugins` is in `plugin`. The workspace is scanned once, on the first `@okfit/` specifier: every
// package.json one level under the root or under `packages/` is read for its name, and the answers are cached.
//
// Plain JavaScript on purpose: a child loads it with no loader of its own. The repository root comes from this file's
// own location, never from the environment, because the e2e tests spawn with a hermetic one. A missing build throws
// and never falls back to source: a silent fallback would hide the very difference this hook exists to expose.
// Anything that is not the name of a package of this workspace is left to the default resolution.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The repository root: this file is `<root>/lib/test/built-siblings.mjs`. */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** `@okfit/<name>` or `@okfit/<name>/<subpath>`. */
const OKFIT_SPECIFIER = /^@okfit\/([a-z][a-z0-9-]*)(\/.+)?$/;

/** Conditions read from an `exports` entry, in preference order. */
const CONDITIONS = ["import", "default"];

/** The file an `exports` entry names for a child that imports it, or `undefined`. */
const targetOf = (entry) => {
	if (typeof entry === "string") return entry;
	if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return undefined;
	for (const condition of CONDITIONS) {
		const target = targetOf(entry[condition]);
		if (target !== undefined) return target;
	}
	return undefined;
};

/** Specifier to resolved file URL: a hook runs once per import, and a bin imports each sibling often. */
const resolved = new Map();

/** Package name to directory, read from the workspace on first use: `undefined` until then. */
let directories;

/** The directories a workspace package sits in: one level under the root, and one level under `packages/`. */
const candidateDirectories = () => {
	const subdirectories = (parent) =>
		existsSync(parent)
			? readdirSync(parent, { withFileTypes: true })
					.filter((entry) => entry.isDirectory() && entry.name !== "node_modules" && !entry.name.startsWith("."))
					.map((entry) => join(parent, entry.name))
			: [];
	return [...subdirectories(join(ROOT, "packages")), ...subdirectories(ROOT)];
};

/** The directory of the workspace package named `name`, or `undefined` when no package has that name. */
const directoryOf = (name) => {
	if (directories === undefined) {
		directories = new Map();
		for (const dir of candidateDirectories()) {
			const manifest = join(dir, "package.json");
			if (!existsSync(manifest)) continue;
			let parsed;
			try {
				parsed = JSON.parse(readFileSync(manifest, "utf8"));
			} catch {
				continue;
			}
			if (typeof parsed?.name === "string" && !directories.has(parsed.name)) directories.set(parsed.name, dir);
		}
	}
	return directories.get(name);
};

/** The built URL of a workspace sibling specifier, or `undefined` when the name is not a package of this workspace. */
const resolveBuilt = (specifier) => {
	const match = OKFIT_SPECIFIER.exec(specifier);
	if (match === null) return undefined;
	const [, shortName, rest] = match;
	const name = `@okfit/${shortName}`;
	// A name no workspace package has is not ours to map.
	const dir = directoryOf(name);
	if (dir === undefined) return undefined;

	const built = join(dir, "dist", "prod", "npm", "pkg");
	const manifestPath = join(built, "package.json");
	const buildFirst = `Build it first: pnpm turbo run build --filter=${name}`;
	if (!existsSync(manifestPath)) {
		throw new Error(`built-siblings: cannot resolve "${specifier}": ${name} has no build at ${built}. ${buildFirst}`);
	}

	const key = rest === undefined ? "." : `.${rest}`;
	const exported = JSON.parse(readFileSync(manifestPath, "utf8")).exports ?? {};
	const target = targetOf(exported[key]);
	if (target === undefined) {
		throw new Error(
			`built-siblings: cannot resolve "${specifier}": the built ${name} does not export "${key}" ` +
				`(it exports ${Object.keys(exported).join(", ") || "nothing"}).`,
		);
	}
	const file = join(built, target);
	if (!existsSync(file)) {
		throw new Error(
			`built-siblings: cannot resolve "${specifier}": the built ${name} exports "${key}" as ${target}, ` +
				`which is missing from ${built}. ${buildFirst}`,
		);
	}
	return pathToFileURL(file).href;
};

registerHooks({
	resolve(specifier, context, nextResolve) {
		let url = resolved.get(specifier);
		if (url === undefined) {
			url = resolveBuilt(specifier);
			if (url === undefined) return nextResolve(specifier, context);
			resolved.set(specifier, url);
		}
		return { url, shortCircuit: true };
	},
});
