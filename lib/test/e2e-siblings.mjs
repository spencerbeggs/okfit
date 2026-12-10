// What an e2e helper puts on a spawned child's `node` command line so the child can load the workspace siblings the
// built bin imports. Read in the TEST process, never in the child: the e2e tests spawn with a hermetic environment.
//
// `OKFIT_E2E_SIBLINGS` picks the siblings the child runs. Unset or `built` loads `built-siblings.mjs`, which maps each
// `@okfit/*` import to the sibling's built package, the code a user installs. `source` loads tsx instead, so the
// child runs the siblings' TypeScript (slower to start; no build of a sibling needed after an edit to it). Any other
// value throws when this module loads, so a typo cannot silently pick a mode.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The environment variable that picks the sibling mode. */
const SIBLINGS_ENV = "OKFIT_E2E_SIBLINGS";

/** Node arguments that load tsx in a child, named by absolute URL because the child's cwd is a sandbox. */
export const TSX_IMPORT = Object.freeze([
	"--import",
	pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
]);

/** Node arguments that load the hook mapping `@okfit/*` imports to their built packages. */
const BUILT_SIBLINGS_IMPORT = Object.freeze([
	"--import",
	pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "built-siblings.mjs")).href,
]);

const requested = process.env[SIBLINGS_ENV];
if (requested !== undefined && requested !== "built" && requested !== "source") {
	throw new Error(
		`${SIBLINGS_ENV} must be "built" or "source" (or unset for "built"), not ${JSON.stringify(requested)}`,
	);
}

/** The mode in force for this test process. */
export const SIBLINGS_MODE = requested === "source" ? "source" : "built";

/** Node arguments for a child that runs a built bin: place them before any other `--import` and the bin. */
export const SIBLINGS_IMPORT = SIBLINGS_MODE === "source" ? TSX_IMPORT : BUILT_SIBLINGS_IMPORT;
