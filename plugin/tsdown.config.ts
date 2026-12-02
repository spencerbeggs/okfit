import { statSync } from "node:fs";
import { join } from "node:path";
import { defineConfig } from "tsdown";

const MAX_BYTES = 512000;

/**
 * Where the hook bundles are written: `hooks/` by default. The test helper sets OKFIT_HOOKS_OUT to a private
 * directory and moves each file into place with a rename, so a reader never sees a half-written bundle.
 */
const outRoot = process.env.OKFIT_HOOKS_OUT ?? "hooks";

/** One self-contained bundle per hook script: every dependency inlined, one file, at most MAX_BYTES. */
const hookBundle = (name: string, entry: string, dir: string) => {
	const outDir = join(outRoot, dir);
	return {
		entry: { [name]: entry },
		format: "esm" as const,
		platform: "node" as const,
		target: "node24",
		outDir,
		clean: false,
		dts: false,
		sourcemap: false,
		noExternal: [/.*/],
		// JSDoc is for readers of the source, not of the bundle: dropping it keeps each hook well under MAX_BYTES.
		// License and annotation comments stay.
		outputOptions: { codeSplitting: false, comments: { legal: true, annotation: true, jsdoc: false } },
		hooks: {
			"build:done": () => {
				const file = join(outDir, `${name}.mjs`);
				const size = statSync(file).size;
				if (size > MAX_BYTES) throw new Error(`okfit: ${file} is ${size} bytes, over the ${MAX_BYTES} byte limit`);
			},
		},
	};
};

export default defineConfig([
	hookBundle("guard", "src/guard/main.ts", "pre-tool-use"),
	hookBundle("write-targets", "src/validate/write-targets.ts", "post-tool-use"),
]);
