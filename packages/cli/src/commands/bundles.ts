import { CliExit, CliFormat } from "@effected/cli-kit";
import { Git } from "@effected/git";
import { CurrentDistribution } from "@effected/kit";
import type { CheckoutReport } from "@okfit/engine";
import {
	BundlesEnvelope,
	MountPlumbing,
	bundlesEnvelope,
	inspectCheckouts,
	jsonError,
	mountCheckouts,
	provideConfig,
	updateCheckouts,
} from "@okfit/engine";
import { Console, Effect, Layer, Option, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { noLocalFlag } from "../internal/bundle-flag.js";
import { resolveSet } from "../internal/bundle-set.js";
import { Format, withFormat } from "../internal/format.js";
import { rootFlag } from "../internal/root.js";
import type { BundlesMode } from "../render/bundles.js";
import { humanBundles } from "../render/bundles.js";
import { oneLine } from "../render/text.js";
import { CLI_VERSION } from "../version.js";

/** K-1: no `mustExist`; `provideConfig` stats the path before any layer is built. */
const configFlag = Flag.File("config").pipe(
	Flag.optional,
	Flag.withDescription("explicit config file; skips discovery"),
);

const fetchFlag = Flag.Boolean("fetch").pipe(
	Flag.withDefault(false),
	Flag.withDescription("fetch each managed checkout first, so the counts are against the remote as it is now"),
);

const namesArg = Argument.String("name").pipe(
	Argument.variadic({ min: 0 }),
	Argument.withDescription(
		"only these checkouts, by the name declared under [checkouts.<name>] (default: every checkout)",
	),
);

/**
 * The plumbing beside the `Git` it runs on. Bound once at module scope and provided to this command group only:
 * no other command builds it.
 */
const MountLayer = MountPlumbing.layer.pipe(Layer.provideMerge(Git.layer));

/**
 * Merges what a write reported with what the checkout looks like now. The write reports hold the `bundles` of the set
 * as it was before the write; a fresh inspection of a re-resolved set holds what is on disk now, so its `bundles`,
 * `state`, `git` and `leftoverModule` replace the report's. The outcome (`action`, `reason`, `detail`, `error`) stays
 * the write's own, and so does a row that is `unavailable` (the remote refused: what the inspection sees is only what
 * was already there) or that carries an `error` (the inspection would repeat the failure).
 *
 * @internal
 */
export const mergeFresh = (
	written: ReadonlyArray<CheckoutReport>,
	fresh: ReadonlyArray<CheckoutReport>,
): ReadonlyArray<CheckoutReport> =>
	written.map((report) => {
		const now = fresh.find((candidate) => candidate.name === report.name);
		if (now === undefined) return report;
		const keepState = report.state === "unavailable" || Option.isSome(report.error);
		return {
			...report,
			bundles: now.bundles,
			...(keepState
				? {}
				: { state: now.state, git: now.git, leftoverModule: now.leftoverModule, resolvedPath: now.resolvedPath }),
		};
	});

interface BundlesInput {
	readonly root: Option.Option<string>;
	readonly config: Option.Option<string>;
	readonly noLocal: boolean;
	readonly names: ReadonlyArray<string>;
	readonly format: typeof Format.Service;
}

const COMMAND = { list: "bundles", mount: "bundles mount", update: "bundles update" } as const;

/** Runs one of the three commands: resolve the set, ask the engine, render, and exit with the envelope's code. */
const handle = (mode: BundlesMode, input: BundlesInput & { readonly fetch: boolean }) =>
	Effect.gen(function* () {
		const cwd = process.cwd();
		const discoveryCwd = Option.getOrElse(input.root, () => cwd);
		const distribution = yield* CurrentDistribution;
		const json = input.format === "json";

		const resolve = resolveSet({
			root: input.root,
			config: input.config,
			// These commands act on checkouts, not bundles: there is no --bundle here.
			bundle: Option.none(),
			noLocal: input.noLocal,
			cwd,
			requireRoot: false,
		});

		const body = Effect.gen(function* () {
			const project = yield* resolve;
			const names = input.names;
			let reports: ReadonlyArray<CheckoutReport>;
			if (mode === "list") {
				reports = yield* inspectCheckouts(project.set, { fetch: input.fetch, names });
			} else {
				const written =
					mode === "mount"
						? yield* mountCheckouts(project.set, { names })
						: yield* updateCheckouts(project.set, { names });
				// The write changed what is on disk: resolve again and read each checkout (no network) so the state, and the
				// bundles it now contributes, are what is there now.
				const again = yield* resolve;
				const fresh = yield* inspectCheckouts(again.set, { fetch: false, names });
				reports = mergeFresh(written, fresh);
			}
			const envelope = bundlesEnvelope({
				okfitVersion: CLI_VERSION,
				command: COMMAND[mode],
				projectRoot: project.set.projectRoot,
				checkouts: reports,
				named: names.length > 0,
				...(Option.isSome(distribution) ? { distribution: distribution.value } : {}),
			});
			if (json) {
				yield* CliFormat.printJson(Schema.encodeSync(BundlesEnvelope)(envelope), { indent: 0 });
			} else {
				for (const text of humanBundles(reports, { mode })) yield* Console.log(text);
			}
			if (envelope.exit_code !== 0) yield* CliExit.set(envelope.exit_code);
		}).pipe(
			// The project's own repository could not be asked about: git failed, which is exit 1, not an infrastructure
			// failure (3). The JSON error envelope's own type holds 3 and 64 only, so this one is written here.
			Effect.catchTag("ProjectGitError", (error) =>
				Effect.gen(function* () {
					yield* Console.error(`error: ${oneLine(error.message)}`);
					if (json) {
						yield* CliFormat.printJson(
							{ ...jsonError(error, CLI_VERSION, Option.getOrUndefined(distribution)), exit_code: 1 },
							{ indent: 0 },
						);
					}
					yield* CliExit.set(1);
				}),
			),
			Effect.provide(MountLayer),
			provideConfig({ explicitConfigPath: input.config, discoveryCwd }),
		);

		// K-22: under --format json a failure also gets a stdout envelope.
		if (json) {
			return yield* body.pipe(
				Effect.tapError((error) =>
					CliFormat.printJson(jsonError(error, CLI_VERSION, Option.getOrUndefined(distribution)), { indent: 0 }),
				),
			);
		}
		return yield* body;
	});

const SHARED =
	'Only checkouts declaring kind = "submodule" or "clone" are managed; a kind = "path" checkout is only reported.';

/**
 * `okfit bundles mount [name...]`: makes each declared, managed checkout present.
 *
 * @public
 */
export const bundlesMountCommand = Command.make(
	"mount",
	{ root: rootFlag, config: configFlag, noLocal: noLocalFlag, names: namesArg },
	withFormat((input) => handle("mount", { ...input, fetch: false })),
).pipe(
	Command.withGlobalFlags([Format]),
	Command.withDescription(
		`Make declared checkouts present: clone a missing clone, add or initialise a missing submodule. A submodule that is already there stays at its pinned commit (mount never moves a pin). A checkout with local work (uncommitted changes, local commits, another branch) is skipped and never discarded. ${SHARED}`,
	),
);

/**
 * `okfit bundles update [name...]`: fast-forwards each managed checkout.
 *
 * @public
 */
export const bundlesUpdateCommand = Command.make(
	"update",
	{ root: rootFlag, config: configFlag, noLocal: noLocalFlag, names: namesArg },
	withFormat((input) => handle("update", { ...input, fetch: false })),
).pipe(
	Command.withGlobalFlags([Format]),
	Command.withDescription(
		`Fast-forward each managed checkout to the remote branch it follows. For a submodule the new commit is staged in the project's repository as the new pin and never committed. A checkout with local work (uncommitted changes, local commits, another branch) is skipped and never discarded. ${SHARED}`,
	),
);

/**
 * `okfit bundles [--fetch] [name...]`: where each declared checkout stands. With `mount` and `update` beneath it.
 *
 * @public
 */
export const bundlesCommand = Command.make(
	"bundles",
	{ root: rootFlag, config: configFlag, noLocal: noLocalFlag, fetch: fetchFlag, names: namesArg },
	withFormat((input) => handle("list", input)),
).pipe(
	Command.withGlobalFlags([Format]),
	Command.withDescription(
		"List the declared checkouts and where each stands (missing, present, behind, dirty). The list changes nothing and runs no network command unless --fetch is given. Subcommands: mount, update.",
	),
	Command.withSubcommands([bundlesMountCommand, bundlesUpdateCommand]),
);
