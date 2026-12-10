import { resolve } from "node:path";
import { LspProcess } from "@effected/lsp/testing";
import type { Effect, PlatformError, Scope } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { ChildProcess } from "effect/process";
import { SIBLINGS_IMPORT } from "../../../../../lib/test/e2e-siblings.mjs";

export { SIBLINGS_IMPORT };

/** The built bin, resolved from this file's own location, never from cwd. */
export const LSP_BIN: string = resolve(
	import.meta.dirname,
	"..",
	"..",
	"..",
	"dist",
	"prod",
	"npm",
	"pkg",
	"bin",
	"okfit-lsp.js",
);

/**
 * Spawn the built LSP bin as a long-lived server with `--stdio` (accepted and
 * ignored; see `protocol/reference.ts`) over the kit's `LspProcess`, with an
 * explicit `env` (`ChildProcess.make` is never given `extendEnv`, so nothing of the
 * parent's environment, an `OTEL_*` variable included, reaches the child). `extraArgs`
 * follow `--stdio` (for example `--clientProcessId=<pid>`); `preload` is a list of
 * `--import` specifiers, each a URL, loaded before the bin and after `SIBLINGS_IMPORT`
 * (`lib/test/e2e-siblings.mjs`), which makes the child load the built `@okfit/*` siblings, or their
 * TypeScript through tsx under `OKFIT_E2E_SIBLINGS=source`.
 */
export const spawnLsp = (
	env: Readonly<Record<string, string>>,
	extraArgs: ReadonlyArray<string> = [],
	preload: ReadonlyArray<string> = [],
): Effect.Effect<LspProcess, PlatformError.PlatformError, ChildProcessSpawner.ChildProcessSpawner | Scope.Scope> =>
	LspProcess.spawn(
		ChildProcess.make(
			process.execPath,
			[...SIBLINGS_IMPORT, ...preload.flatMap((url) => ["--import", url]), LSP_BIN, "--stdio", ...extraArgs],
			{ env },
		),
	);
