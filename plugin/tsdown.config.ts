import { statSync } from "node:fs";
import type { UserConfig } from "tsdown";
import { defineConfig } from "tsdown";

const MAX_BYTES = 512000;

/** One self-contained hook script: every dependency inlined, never over the byte cap. */
const hook = (name: string, entry: string, outDir: string): UserConfig => ({
	entry: { [name]: entry },
	format: "esm",
	platform: "node",
	target: "node24",
	outDir,
	clean: false,
	dts: false,
	sourcemap: false,
	noExternal: [/.*/],
	outputOptions: { codeSplitting: false },
	hooks: {
		"build:done": () => {
			const file = `${outDir}/${name}.mjs`;
			const size = statSync(file).size;
			if (size > MAX_BYTES) {
				throw new Error(`okfit: ${file} is ${size} bytes, over the ${MAX_BYTES} byte limit`);
			}
		},
	},
});

export default defineConfig([
	hook("guard", "src/guard/main.ts", "hooks/pre-tool-use"),
	hook("remind", "src/stop/main.ts", "hooks/stop"),
]);
