import { CliExit, CliFormat } from "@effected/cli-kit";
import { Git } from "@effected/git";
import { CurrentDistribution } from "@effected/kit";
import { OkfVersion } from "@okfit/core";
import { JsonEnvelope, Now, collectSet, forDiagnostics, json, jsonError, provideConfig, runSet } from "@okfit/engine";
import { GitHistory } from "@okfit/profiles";
import { Effect, Layer, Option, Path, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { bundleFlag, noLocalFlag, verboseFlag } from "../internal/bundle-flag.js";
import { localTrackedFindings, printSources, resolveSet, scopeSet } from "../internal/bundle-set.js";
import { Format, withFormat } from "../internal/format.js";
import { printSetText } from "../internal/print-set.js";
import { rootFlag } from "../internal/root.js";
import { CLI_VERSION } from "../version.js";

/** K-1: no `mustExist` — the handler stats the path itself, before building any layer. */
const configFlag = Flag.File("config").pipe(
	Flag.optional,
	Flag.withDescription("explicit config file; skips discovery"),
);

/** Scope: report only these files' diagnostics; the bundle still loads whole so link lints stay right. */
const targetsArg = Argument.String("targets").pipe(
	Argument.variadic({ min: 0 }),
	Argument.withDescription(
		"only report diagnostics for these files: concept ids or paths; the whole bundle still loads",
	),
);

/** S-31: skips `Provenance.lint`'s git tier for this invocation, without touching `[lint]`. */
const skipProvenanceFlag = Flag.Boolean("skip-provenance").pipe(
	Flag.withDefault(false),
	Flag.withDescription(
		"skip the git-backed lints (generated-at-drift's git tier, resource-ignored, resource-untracked) for this run",
	),
);

/**
 * `okfit lint [targets...] [--root <dir>] [--config <file>] [--format human|json] [--skip-provenance]`.
 *
 * Same handler skeleton as `commands/validate.ts` — stat `--config` (K-1)
 * via `provideConfig`, discover, resolve the profile and roots through
 * `resolveProjectConfig`, run the engine's `validate/run.ts#run` (both
 * conformance AND lint tiers still run — core's `Validate.all` does not
 * separate them), render, and set the exit code — except the CONFORMANCE
 * tier is dropped from what this command collects and reports:
 * `collect([], result.report.lint, result.profileDiagnostics)`, never
 * `result.report.conformance`. `conformance_errors` in the JSON envelope's
 * `summary` is therefore always `0`.
 *
 * @public
 */
export const lintCommand = Command.make(
	"lint",
	{
		targets: targetsArg,
		root: rootFlag,
		config: configFlag,
		bundle: bundleFlag,
		noLocal: noLocalFlag,
		verbose: verboseFlag,
		skipProvenance: skipProvenanceFlag,
	},
	withFormat((input) =>
		Effect.gen(function* () {
			const cwd = process.cwd();
			const discoveryCwd = Option.getOrElse(input.root, () => cwd);
			const now = yield* Now;
			const path = yield* Path.Path;
			const distribution = yield* CurrentDistribution;

			const body = Effect.gen(function* () {
				const project = yield* resolveSet({
					root: input.root,
					config: input.config,
					bundle: input.bundle,
					noLocal: input.noLocal,
					cwd,
				});
				const { resolved, set, selected } = project;
				if (input.verbose) yield* printSources(set);

				const result = yield* runSet({
					set,
					bundles: selected,
					now,
					skipProvenance: input.skipProvenance,
				}).pipe(Effect.provide(Layer.mergeAll(Git.layer, GitHistory.layer)));
				const tracked =
					input.skipProvenance || project.named
						? []
						: yield* localTrackedFindings(set, resolved.config).pipe(Effect.provide(Git.layer));
				const collected = collectSet({ ...result, issues: project.named ? [] : [...result.issues, ...tracked] });
				// lint reports the lint and profile tiers only, never conformance.
				const ran = result.runs.flatMap((run) =>
					Option.isSome(run.result) ? [{ name: run.entry.name, bundle: run.result.value.bundle }] : [],
				);
				const diagnostics = yield* scopeSet(
					collected.diagnostics.filter((d) => d.source !== "core.conformance"),
					input.targets,
					ran,
					cwd,
				);
				const code = forDiagnostics(diagnostics);

				if (input.format === "json") {
					const sole = result.runs.length === 1 ? result.runs[0] : undefined;
					const soleResult = sole === undefined ? undefined : Option.getOrUndefined(sole.result);
					const envelope = json({
						okfitVersion: CLI_VERSION,
						producer: "okfit",
						okfVersion: soleResult === undefined ? null : Option.getOrNull(OkfVersion.declared(soleResult.bundle)),
						root: sole === undefined ? set.projectRoot : sole.entry.root,
						profile:
							soleResult === undefined || sole === undefined
								? null
								: Option.match(sole.entry.profile, { onNone: () => null, onSome: (p) => p.name }),
						exitCode: code,
						concepts: collected.concepts,
						diagnostics,
						bundles: collected.bundles,
						configSources: set.sources,
						// exactOptionalPropertyTypes: omit the key rather than set it to undefined.
						...(Option.isSome(distribution) ? { distribution: distribution.value } : {}),
					});
					yield* CliFormat.printJson(Schema.encodeSync(JsonEnvelope)(envelope), { indent: 0 });
				} else {
					yield* printSetText({ set, runs: result.runs, diagnostics, named: project.named, cwd, path });
				}

				yield* CliExit.set(code);
			}).pipe(provideConfig({ explicitConfigPath: input.config, discoveryCwd }));

			// K-22: under --format json, an infrastructure failure ALSO gets a stdout
			// envelope, alongside the usual stderr rendering CliRuntime.reportFailures
			// does in bin.ts. tapError re-fails unchanged so that rendering still runs.
			if (input.format === "json") {
				return yield* body.pipe(
					Effect.tapError((error) =>
						CliFormat.printJson(jsonError(error, CLI_VERSION, Option.getOrUndefined(distribution)), { indent: 0 }),
					),
				);
			}
			return yield* body;
		}),
	),
).pipe(
	Command.withGlobalFlags([Format]),
	Command.withDescription(
		"Load config and bundle, run lint checks (and the profile check), and render the diagnostics; never conformance.",
	),
);
