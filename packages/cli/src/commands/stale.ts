import { CliFormat, CliInteractive, Doc } from "@effected/cli-kit";
import { Git } from "@effected/git";
import { CurrentDistribution } from "@effected/kit";
import { OkfVersion } from "@okfit/core";
import {
	Now,
	StaleEnvelope,
	VerifySelectionError,
	jsonError,
	provideConfig,
	runStale,
	staleEnvelope,
} from "@okfit/engine";
import { Console, DateTime, Effect, Option, Path, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import { bundleFlag, noLocalFlag } from "../internal/bundle-flag.js";
import { resolveSet, soleBundle } from "../internal/bundle-set.js";
import { Format, withFormat } from "../internal/format.js";
import { rootFlag } from "../internal/root.js";
import { displayRoot } from "../render/human.js";
import { humanMalformed, humanStaleDoc, staleSummary } from "../render/stale.js";
import { CLI_VERSION } from "../version.js";
import { reverifyStale } from "./stale-verify.js";

/** K-1: no `mustExist` — the handler stats the path itself, before building any layer. */
const configFlag = Flag.File("config").pipe(
	Flag.optional,
	Flag.withDescription("explicit config file; skips discovery"),
);

const verifyFlag = Flag.Boolean("verify").pipe(
	Flag.withDefault(false),
	Flag.withDescription("after the report, pick stale concepts to re-verify and roll their stale_after forward"),
);

const dryRunFlag = Flag.Boolean("dry-run").pipe(
	Flag.withDefault(false),
	Flag.withDescription("with --verify, show what would be written without writing it"),
);

/**
 * `okfit stale [--root <dir>] [--config <file>] [--format human|json]`.
 *
 * Same handler skeleton as `commands/validate.ts`/`commands/context.ts` —
 * stat `--config` (K-1) via `provideConfig`, resolve the project and
 * bundle roots through `resolveProjectConfig` — then it diverges:
 * `@okfit/engine`'s `runStale` (`Bundle.load` then
 * `Derive.staleReport(bundle, now)`), render, and always exit `0`: this is
 * a report, not a check, and the `stale` lint rule (part of `okfit
 * validate`/`okfit lint`) is where staleness fails a run.
 *
 * @public
 */
export const staleCommand = Command.make(
	"stale",
	{
		root: rootFlag,
		config: configFlag,
		bundle: bundleFlag,
		noLocal: noLocalFlag,
		verify: verifyFlag,
		dryRun: dryRunFlag,
	},
	withFormat((input) =>
		Effect.gen(function* () {
			const cwd = process.cwd();
			const discoveryCwd = Option.getOrElse(input.root, () => cwd);
			const now = yield* Now;
			const path = yield* Path.Path;
			const distribution = yield* CurrentDistribution;

			const body = Effect.gen(function* () {
				// Decide before loading the bundle or printing anything: a run that
				// cannot mount a screen (agent/ci audience, a pipe, --format json) is a
				// plain 64, exactly as for bare `okfit verify`.
				if (input.dryRun && !input.verify) return yield* new VerifySelectionError({ reason: "dry-run-needs-verify" });
				if (input.verify && !(yield* CliInteractive)) {
					return yield* new VerifySelectionError({ reason: "no-selection" });
				}
				const project = yield* resolveSet({
					root: input.root,
					config: input.config,
					bundle: input.bundle,
					noLocal: input.noLocal,
					cwd,
				});
				// A stale report is one bundle's: the one named, or the only one present.
				const entry = yield* soleBundle(project, "stale");
				const { root: bundleRoot, profile } = entry;

				const result = yield* runStale({ root: bundleRoot, now });
				const envelope = staleEnvelope({
					okfitVersion: CLI_VERSION,
					producer: "okfit",
					okfVersion: Option.getOrNull(OkfVersion.declared(result.bundle)),
					root: bundleRoot,
					profile: Option.match(profile, { onNone: () => null, onSome: (p) => p.name }),
					now,
					concepts: result.bundle.concepts.size,
					items: result.items,
					malformed: result.malformed,
					// exactOptionalPropertyTypes: omit the key rather than set it to undefined.
					...(Option.isSome(distribution) ? { distribution: distribution.value } : {}),
				});

				if (input.format === "json") {
					yield* CliFormat.printJson(Schema.encodeSync(StaleEnvelope)(envelope), { indent: 0 });
				} else {
					yield* Doc.print(humanStaleDoc(envelope.items, { root: bundleRoot }));
					for (const line of humanMalformed(envelope.malformed)) yield* Console.log(line);
					yield* Console.error(
						staleSummary(
							envelope.summary.stale,
							envelope.summary.concepts,
							displayRoot(cwd, bundleRoot, path),
							envelope.summary.malformed,
						),
					);
					if (input.verify) {
						yield* reverifyStale({
							bundleRoot,
							projectRoot: entry.projectRoot,
							config: entry.config,
							entry,
							now,
							// Whole seconds: the attestation `at` is written without fractional digits, like every other `at`.
							at: DateTime.startOf(now, "second"),
							dryRun: input.dryRun,
						}).pipe(
							Effect.catchTag("NotInteractive", () =>
								Effect.fail(new VerifySelectionError({ reason: "no-selection" })),
							),
						);
					}
				}
			}).pipe(
				Effect.provide(Git.layer),
				provideConfig({ explicitConfigPath: input.config, discoveryCwd }),
				// #217: machine output never prompts. Narrows only.
				CliInteractive.unless(input.format === "json"),
			);

			// K-22: under --format json, an infrastructure failure ALSO gets a stdout
			// envelope, reusing @okfit/engine's render/json.ts#jsonError unchanged —
			// the same idiom validate.ts/context.ts/verify.ts/sync.ts already share.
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
		"List every concept whose stale_after instant has passed as of now, with how many whole days past it.",
	),
);
