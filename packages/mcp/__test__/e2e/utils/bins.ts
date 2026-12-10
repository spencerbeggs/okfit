import { resolve } from "node:path";

/** The repository root, resolved from this file's own location. */
export const REPO_ROOT: string = resolve(import.meta.dirname, "..", "..", "..", "..", "..");

/** The built `okfit-mcp` bin, resolved from this file's own location, never from cwd. */
export const MCP_BIN: string = resolve(
	import.meta.dirname,
	"..",
	"..",
	"..",
	"dist",
	"prod",
	"npm",
	"pkg",
	"bin",
	"okfit-mcp.js",
);

/** The built `okfit` bin of `@okfit/cli`. */
export const CLI_BIN: string = resolve(REPO_ROOT, "packages", "cli", "dist", "prod", "npm", "pkg", "bin", "okfit.js");

/**
 * Node arguments that make a spawned child load the `@okfit/*` siblings the built bins import: the built packages by
 * default, their TypeScript through tsx under `OKFIT_E2E_SIBLINGS=source` (`lib/test/e2e-siblings.mjs`). Place them
 * before any other `--import` and the bin.
 */
export { SIBLINGS_IMPORT } from "../../../../../lib/test/e2e-siblings.mjs";
