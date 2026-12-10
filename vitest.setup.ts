import { AgentPlugin } from "@vitest-agent/plugin";
import { buildCommand } from "./lib/scripts/test-builds.js";
import { parseTier } from "./lib/scripts/test-tiers.js";

export function setup() {
	// Builds only what the tier's tests read (lib/scripts/test-builds.ts); no tier builds the whole workspace.
	AgentPlugin.runScript(["pnpm", "exec", ...buildCommand(parseTier(process.env.OKFIT_TEST_TIER))]);
}
