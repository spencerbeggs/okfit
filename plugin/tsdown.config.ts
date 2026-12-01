import { statSync } from "node:fs";
import { defineConfig } from "tsdown";

const OUT_FILE = "hooks/pre-tool-use/guard.mjs";
const MAX_BYTES = 512000;

export default defineConfig({
	entry: { guard: "src/guard/main.ts" },
	format: "esm",
	platform: "node",
	target: "node24",
	outDir: "hooks/pre-tool-use",
	clean: false,
	dts: false,
	sourcemap: false,
	// One self-contained file: inline every dependency.
	noExternal: [/.*/],
	outputOptions: { codeSplitting: false },
	hooks: {
		"build:done": () => {
			const size = statSync(OUT_FILE).size;
			if (size > MAX_BYTES) {
				throw new Error(`okfit: ${OUT_FILE} is ${size} bytes, over the ${MAX_BYTES} byte limit`);
			}
		},
	},
});
