import { CliExit, CliFormat } from "@effected/cli-kit";
import { Git } from "@effected/git";
import type { Distribution } from "@effected/kit";
import { CurrentDistribution, ErrorText } from "@effected/kit";
import { RepoIdentity } from "@okfit/core";
import type { CheckoutDeclaration, CheckoutReport } from "@okfit/engine";
import {
	BundleSetConfigError,
	BundlesEnvelope,
	DeclareCheckoutError,
	MountPlumbing,
	bundlesEnvelope,
	declarationHoldsCredential,
	declareCheckout,
	ensureConfigFileIgnored,
	inspectCheckouts,
	jsonError,
	localConfigPath,
	localTrackedFindings,
	mountCheckouts,
	provideConfig,
	resolveProjectConfig,
	updateCheckouts,
	validateDeclaration,
} from "@okfit/engine";
import { Console, Effect, Layer, Option, Path, Result, Schema } from "effect";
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
 * `state`, `git` and `leftoverModule` replace the report's (the write's `fetchedNow` is carried over: the re-read fetches
 * nothing). The outcome (`action`, `reason`, `detail`, `error`) stays the write's own, and so does a row that is `unavailable` (the remote refused: what the inspection sees is only what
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
		// The re-read runs no network command, so whether THIS command fetched the checkout is the write's to say.
		const fetchedNow = Option.exists(report.git, (git) => git.fetchedNow === true);
		return {
			...report,
			bundles: now.bundles,
			...(keepState
				? {}
				: {
						state: now.state,
						git: fetchedNow ? Option.map(now.git, (git) => ({ ...git, fetchedNow: true })) : now.git,
						leftoverModule: now.leftoverModule,
						resolvedPath: now.resolvedPath,
					}),
		};
	});

/**
 * What `bundles add` wrote, carried into the mount that follows so its output starts from it.
 *
 * @internal
 */
interface Added {
	readonly name: string;
	/** Absolute path of the config file the table went into. */
	readonly configPath: string;
	readonly local: boolean;
}

/**
 * `okfit bundles add --format json`: what was declared, and the `bundles mount` envelope of the mount that followed
 * (`null` with `--no-mount`). The engine's envelope is strict, so the extra keys live in this CLI-level document
 * instead of being added to it.
 *
 * @public
 */
export const BundlesAddEnvelope = Schema.Struct({
	schema: Schema.Literal(1),
	command: Schema.Literal("bundles add"),
	added: Schema.Struct({ name: Schema.String, config_path: Schema.String, local: Schema.Boolean }),
	mount: Schema.NullOr(BundlesEnvelope),
	exit_code: Schema.Literals([0, 1, 64]),
});
/** @public */
export type BundlesAddEnvelope = typeof BundlesAddEnvelope.Type;

const addedDocument = (added: Added, mount: BundlesEnvelope | null): BundlesAddEnvelope => ({
	schema: 1,
	command: "bundles add",
	added: { name: added.name, config_path: added.configPath, local: added.local },
	mount,
	exit_code: mount === null ? 0 : mount.exit_code,
});

/** Whether a mount left the checkout where `add` wanted it: present, nothing refused, nothing skipped. */
const completed = (reports: ReadonlyArray<CheckoutReport>): boolean =>
	reports.every(
		(report) =>
			Option.isNone(report.error) &&
			Option.exists(report.action, (action) => ["added", "initialized", "cloned", "unchanged"].includes(action)),
	);

/**
 * For two bundles of one name, who holds them and what to do about it. The engine's `BundleSetConfigError` carries the
 * clash in its fields: `reason` names the bundle and each of `declarations` begins with where it was declared
 * (`[checkouts.<name>] ...`, else the project's own bundle: `[bundle]`, `[bundles.<n>]`, `[bundle_set] ...`).
 */
/** @internal */
export const hintFor = (error: unknown): string | undefined => {
	if (!Schema.is(BundleSetConfigError)(error)) return undefined;
	const named = /^bundle name "(.*)" is declared more than once$/s.exec(error.reason);
	if (named === null || error.declarations.length < 2) return undefined;
	const bundle = oneLine(named[1] ?? "");
	const checkouts = error.declarations.flatMap((declaration) => {
		const holder = /^\[checkouts\.([^\]]+)\]/.exec(declaration);
		return holder === null ? [] : [oneLine(holder[1] ?? "")];
	});
	if (checkouts.length === 0) return undefined;
	const own = checkouts.length < error.declarations.length;
	const list = (names: ReadonlyArray<string>) =>
		names.length <= 2 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;
	const holders = own
		? `this project's own bundle and ${checkouts.length === 1 ? "checkout" : "checkouts"} ${list(checkouts)}`
		: `checkouts ${list(checkouts)}`;
	const target = own
		? checkouts.length === 1
			? `checkout ${list(checkouts)}`
			: "one of those checkouts"
		: "one of them";
	return `hint: ${holders} each hold a bundle named "${bundle}"; set bundles = [...] on ${target} to take only the bundles you want`;
};

interface BundlesInput {
	readonly root: Option.Option<string>;
	readonly config: Option.Option<string>;
	readonly noLocal: boolean;
	readonly names: ReadonlyArray<string>;
	readonly format: typeof Format.Service;
	/** Set by `bundles add`: what it wrote, so the mount's output carries it. */
	readonly added?: Added;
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
			let setError: { readonly message: string; readonly hint: string | undefined } | undefined;
			if (mode === "list") {
				reports = yield* inspectCheckouts(project.set, { fetch: input.fetch, names });
			} else {
				const written =
					mode === "mount"
						? yield* mountCheckouts(project.set, { names })
						: yield* updateCheckouts(project.set, { names });
				// The write changed what is on disk: resolve again and read each checkout (no network) so the state, and the
				// bundles it now contributes, are what is there now. When that fails (the new bundles make a set that cannot
				// exist: two mounted repositories each hold a bundle of one name) the write is still reported, from its own
				// reports, and the failure rides beside it: it never hides what was changed.
				const again = yield* Effect.result(
					Effect.flatMap(resolve, (next) => inspectCheckouts(next.set, { fetch: false, names })),
				);
				if (Result.isSuccess(again)) {
					reports = mergeFresh(written, again.success);
				} else {
					// What the set now says is unknown, so no bundle is listed.
					reports = written.map((report) => ({ ...report, bundles: [] }));
					setError = { message: ErrorText.describe(again.failure), hint: hintFor(again.failure) };
				}
			}
			const envelope = bundlesEnvelope({
				okfitVersion: CLI_VERSION,
				command: COMMAND[mode],
				projectRoot: project.set.projectRoot,
				checkouts: reports,
				named: names.length > 0,
				...(setError === undefined ? {} : { setError: setError.message }),
				...(Option.isSome(distribution) ? { distribution: distribution.value } : {}),
			});
			if (json) {
				const encoded = Schema.encodeSync(BundlesEnvelope)(envelope);
				yield* CliFormat.printJson(
					input.added === undefined
						? encoded
						: Schema.encodeSync(BundlesAddEnvelope)(addedDocument(input.added, encoded)),
					{ indent: 0 },
				);
			} else {
				for (const text of humanBundles(reports, { mode })) yield* Console.log(text);
				if (input.added !== undefined && !completed(reports)) {
					yield* Console.log(
						`the checkout is declared; run okfit bundles mount ${oneLine(input.added.name)} when the repository is reachable`,
					);
				}
			}
			if (setError !== undefined) {
				yield* Console.error(`error: ${oneLine(setError.message)}`);
				if (setError.hint !== undefined) yield* Console.error(setError.hint);
				yield* Console.error("the checkouts above were changed on disk; fix the config and run okfit bundles again");
			}
			if (envelope.exit_code !== 0) yield* CliExit.set(envelope.exit_code);
		}).pipe(
			// A set that cannot exist is a refused request (64); say which declarations clash, when the error carries them.
			Effect.catchTag("BundleSetConfigError", (error) =>
				Effect.gen(function* () {
					if (json) {
						yield* CliFormat.printJson(jsonError(error, CLI_VERSION, Option.getOrUndefined(distribution)), {
							indent: 0,
						});
					}
					yield* Console.error(`error: ${oneLine(error.message)}`);
					const hint = hintFor(error);
					if (hint !== undefined) yield* Console.error(hint);
					yield* CliExit.set(64);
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

const repoArg = Argument.String("repo").pipe(
	Argument.withDescription(
		"the repository's identity: owner/name (GitHub), host/owner/name, or an https, ssh or scp URL (a local path or file:// URL names no repository: give --url for where to fetch it)",
	),
);

const addFlags = {
	root: rootFlag,
	config: configFlag,
	// Declared only to be refused: `--no-local` elsewhere means "ignore the local file", and `add` always reads it
	// (without the declaration effect/cli would read it as the negation of `--local`).
	noLocal: Flag.Boolean("no-local").pipe(
		Flag.withDefault(false),
		Flag.withDescription("not accepted here: add always reads okfit.local.toml (use --local to write there)"),
	),
	name: Flag.String("name").pipe(
		Flag.optional,
		Flag.withDescription("the checkout's name (default: the last segment of <repo>, lower-cased)"),
	),
	path: Flag.String("path").pipe(
		Flag.optional,
		Flag.withDescription("where the checkout sits, relative to the config file (default: bundles/<name>)"),
	),
	kind: Flag.Literals("kind", ["submodule", "clone"] as const).pipe(
		Flag.optional,
		Flag.withDescription("submodule (default; committed) or clone (the default with --local)"),
	),
	url: Flag.String("url").pipe(
		Flag.optional,
		Flag.withDescription(
			"where to fetch from, when it is not the https URL derived from <repo> (an ssh address, a mirror, a file:// URL)",
		),
	),
	branch: Flag.String("branch").pipe(
		Flag.optional,
		Flag.withDescription("the remote branch to follow (default: the remote's default branch)"),
	),
	bundles: Flag.String("bundles").pipe(
		Flag.optional,
		Flag.withDescription("comma-separated bundle names to take (default: every bundle the repository discovers)"),
	),
	access: Flag.Literals("access", ["read", "read-write"] as const).pipe(
		Flag.optional,
		Flag.withDescription("read or read-write (default: the schema's)"),
	),
	purpose: Flag.String("purpose").pipe(
		Flag.optional,
		Flag.withDescription("what the checkout is for, told to an agent at session start"),
	),
	local: Flag.Boolean("local").pipe(
		Flag.withDefault(false),
		Flag.withDescription(
			"declare it in the git-ignored local config (okfit.local.toml) as a clone, not in the project config",
		),
	),
	noMount: Flag.Boolean("no-mount").pipe(
		Flag.withDefault(false),
		Flag.withDescription("only declare the checkout; do not mount it"),
	),
};

/**
 * Splits `--bundles a,b`: each name trimmed. An empty element stays and the config's own name check refuses it.
 */
const splitBundles = (value: string): ReadonlyArray<string> => value.split(",").map((name) => name.trim());

/** A failure that exits 1 and carries no exit code of its own: its text on stderr, and under `--format json` the error envelope with code 1. */
const failure = (error: { readonly message: string }, json: boolean, distribution: Option.Option<Distribution>) =>
	Effect.gen(function* () {
		yield* Console.error(`error: ${oneLine(error.message)}`);
		if (json) {
			yield* CliFormat.printJson(
				{ ...jsonError(error, CLI_VERSION, Option.getOrUndefined(distribution)), exit_code: 1 },
				{ indent: 0 },
			);
		}
		yield* CliExit.set(1);
	});

/**
 * `okfit bundles add`: validate first (the config's own checks and the engine's per-checkout rules, on the set the
 * declaration would make, with nothing written), then write the table, then mount that one checkout.
 */
const handleAdd = (input: {
	readonly repo: string;
	readonly root: Option.Option<string>;
	readonly config: Option.Option<string>;
	readonly name: Option.Option<string>;
	readonly path: Option.Option<string>;
	readonly kind: Option.Option<"submodule" | "clone">;
	readonly url: Option.Option<string>;
	readonly branch: Option.Option<string>;
	readonly bundles: Option.Option<string>;
	readonly access: Option.Option<"read" | "read-write">;
	readonly purpose: Option.Option<string>;
	readonly local: boolean;
	readonly noLocal: boolean;
	readonly noMount: boolean;
	readonly format: typeof Format.Service;
}) =>
	Effect.gen(function* () {
		const cwd = process.cwd();
		const discoveryCwd = Option.getOrElse(input.root, () => cwd);
		const distribution = yield* CurrentDistribution;
		const json = input.format === "json";
		const path = yield* Path.Path;

		const declareAndWrite = Effect.gen(function* () {
			if (input.noLocal) {
				return yield* new DeclareCheckoutError({
					code: "flag-unsupported",
					checkout: "",
					detail:
						"--no-local has no meaning for bundles add: add always reads okfit.local.toml (pass --local to write the checkout there)",
				});
			}
			const identity = RepoIdentity.normalize(input.repo.trim());
			if (Option.isNone(identity)) {
				return yield* new DeclareCheckoutError({
					code: "repo-no-identity",
					checkout: "",
					detail: `"${oneLine(input.repo)}" names no repository (a local path or a file:// URL has no owner/name); give the repository's identity as <repo> (owner/name, host/owner/name, or an https, ssh or scp URL) and where to fetch it from with --url`,
				});
			}
			const name = Option.getOrElse(input.name, () => (identity.value.split("/").at(-1) ?? "").toLowerCase());
			const declaration: CheckoutDeclaration = {
				name,
				repo: input.repo.trim(),
				url: input.url,
				path: Option.getOrElse(input.path, () => `bundles/${name}`),
				kind: Option.getOrElse(input.kind, () => (input.local ? "clone" : "submodule")),
				branch: input.branch,
				bundles: Option.map(input.bundles, splitBundles),
				access: input.access,
				purpose: input.purpose,
			};

			const resolved = yield* resolveProjectConfig({
				pathArg: input.root,
				explicitConfigPath: input.config,
				cwd,
				noLocal: false,
			});
			const project = resolved.sources.find((source) => source.tier === "project");
			if (project === undefined) {
				return yield* new DeclareCheckoutError({
					code: "no-config",
					checkout: name,
					detail:
						"no project config file was found to declare the checkout in; run okfit init (or okfit init --knowledge-repo) first",
				});
			}
			const file = input.local ? localConfigPath(project.path) : project.path;

			// One serialised edit under ONE lock per project (beside the project config, whichever file is written): the
			// validation (the config read again, the duplicate check and the placement rules, nothing written), the read,
			// the splice, the confined write and the read-back. Every refusal happens before any byte is written.
			yield* declareCheckout({
				file,
				lockFile: project.path,
				declaration,
				// The project config is never created here (it was found, so it must still be there); the local one is.
				mayCreate: input.local,
				lock: { owner: String(process.pid) },
				check: Effect.flatMap(
					resolveProjectConfig({ pathArg: input.root, explicitConfigPath: input.config, cwd, noLocal: false }),
					(fresh) => validateDeclaration({ resolved: fresh, declaration, local: input.local }),
				),
			});

			if (input.local) {
				const ignored = yield* ensureConfigFileIgnored(resolved.projectRoot, file);
				if (ignored.outcome === "skipped") {
					yield* Console.error(`warning: skipped ${oneLine(ignored.path)}: ${oneLine(ignored.reason ?? "")}`);
				}
				if (declarationHoldsCredential(declaration)) {
					yield* Console.error(
						`the local config now holds a credential; keep ${oneLine(path.relative(cwd, file))} out of version control`,
					);
				}
				// Git already tracks the local file: written all the same, but say so (the `config-local-tracked` lint's words).
				const again = yield* resolveSet({
					root: input.root,
					config: input.config,
					bundle: Option.none(),
					noLocal: false,
					cwd,
					requireRoot: false,
				});
				const tracked = yield* localTrackedFindings(again.set).pipe(Effect.provide(Git.layer));
				for (const finding of tracked) yield* Console.error(`warning: ${oneLine(finding.message)}`);
			}
			return { name, file } as const;
		});

		const body = Effect.gen(function* () {
			const written = yield* declareAndWrite;
			const added: Added = { name: written.name, configPath: written.file, local: input.local };
			const addedLine = `added checkout ${oneLine(added.name)} to ${oneLine(path.relative(cwd, added.configPath))}`;
			if (input.noMount) {
				if (json) {
					yield* CliFormat.printJson(Schema.encodeSync(BundlesAddEnvelope)(addedDocument(added, null)), { indent: 0 });
				} else {
					yield* Console.log(addedLine);
				}
				return;
			}
			if (!json) yield* Console.log(addedLine);
			yield* handle("mount", {
				root: input.root,
				config: input.config,
				noLocal: false,
				names: [added.name],
				format: input.format,
				fetch: false,
				added,
			});
		}).pipe(
			// The file changed under us, is locked by another process, or could not be read or written: exit 1.
			Effect.catchTags({
				CheckoutConfigChangedError: (error) => failure(error, json, distribution),
				CheckoutConfigLockedError: (error) => failure(error, json, distribution),
				CheckoutConfigLockInTheWayError: (error) => failure(error, json, distribution),
				CheckoutConfigGoneError: (error) => failure(error, json, distribution),
				CheckoutConfigIoError: (error) => failure(error, json, distribution),
			}),
			Effect.provide(MountLayer),
			provideConfig({ explicitConfigPath: input.config, discoveryCwd }),
		);

		if (json) {
			return yield* body.pipe(
				Effect.tapError((error) =>
					CliFormat.printJson(jsonError(error, CLI_VERSION, Option.getOrUndefined(distribution)), { indent: 0 }),
				),
			);
		}
		return yield* body;
	});

/**
 * `okfit bundles add <repo>`: declares a checkout in the project config (or, with `--local`, the git-ignored local
 * config) by a format-preserving edit, then mounts it.
 *
 * @public
 */
export const bundlesAddCommand = Command.make(
	"add",
	{ repo: repoArg, ...addFlags },
	withFormat((input) => handleAdd(input)),
).pipe(
	Command.withGlobalFlags([Format]),
	Command.withDescription(
		"Declare a repository as a checkout and mount it: writes a [checkouts.<name>] table into the project config (or the git-ignored okfit.local.toml with --local, as a clone), keeping every other byte of the file, then runs bundles mount for it. Nothing is written when the name is taken or the declaration is refused. With --no-mount it only declares. The mount can fail or be unavailable without undoing the declaration.",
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
		"List the declared checkouts and where each stands (missing, present, behind, dirty): bare `okfit bundles [--fetch] [<name>...]` is the list, and the subcommands add, mount and update follow it. The list changes nothing and runs no network command unless --fetch is given. A checkout named like a subcommand is addressed as `okfit bundles -- <name>`.",
	),
	Command.withSubcommands([bundlesAddCommand, bundlesMountCommand, bundlesUpdateCommand]),
);
