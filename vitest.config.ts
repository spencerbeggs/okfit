import { AgentPlugin } from "@vitest-agent/plugin";
import type { TestProjectConfiguration } from "vitest/config";
import { configDefaults, defineConfig } from "vitest/config";

// One project per workspace package that has tests. Tests live in `__test__/`; a new package, or a
// test file somewhere else, is collected only once it is listed here.
const project = (name: string, dir: string, setupFiles?: ReadonlyArray<string>): TestProjectConfiguration => ({
	extends: true,
	test: {
		name,
		environment: "node",
		include: [`${dir}/__test__/**/*.{test,spec}.{ts,tsx,js,jsx}`],
		exclude: [...configDefaults.exclude, `${dir}/__test__/{fixtures,snapshots,utils}/**`],
		...(setupFiles ? { setupFiles: [...setupFiles] } : {}),
	},
});

const projects: Array<TestProjectConfiguration> = [
	project("@okfit/cli", "packages/cli"),
	project("@okfit/core", "packages/core"),
	project("@okfit/engine", "packages/engine"),
	project("@okfit/lsp", "packages/lsp"),
	project("@okfit/mcp", "packages/mcp"),
	project("@okfit/plugin", "packages/plugin"),
	// The setup file keeps every git spawn in this project away from the host's git config.
	project("@okfit/profiles", "packages/profiles", ["packages/profiles/vitest.setup.ts"]),
	project("@okfit/ai-plugins", "plugin"),
	project("@okfit/vscode-extension", "vscode"),
	// Scratchpad is a local-only probe venue: a normal project on dev machines, invisible to ci:test.
	...(process.env.CI ? [] : [project("scratchpad", "scratchpad")]),
];

export default defineConfig({
	plugins: [
		AgentPlugin({
			console: {
				human: "stream",
				agent: "agent",
			},
			// Targets are reported, never enforced: a missed one does not fail a run.
			coverageTargets: { lines: 70, functions: 70, statements: 70, branches: 65 },
		}),
	],
	test: {
		projects,
		// A test has a tag because its file says so (`@module-tag e2e` or `int` at the top); `int` and
		// `e2e` carry the longer timeouts.
		tags: [...AgentPlugin.TAGS],
		pool: "forks",
		globalSetup: ["vitest.setup.ts"],
		coverage: {
			provider: "v8",
			exclude: [
				"**/*.{test,spec}.ts",
				"packages/*/src/bin.ts",
				"packages/*/src/main.ts",
				"packages/plugin/src/bin/*.ts",
				"scratchpad/**",
				"vscode/server/**",
				"vscode/src/extension.ts",
				"vscode/src/generated/**",
			],
		},
	},
});
