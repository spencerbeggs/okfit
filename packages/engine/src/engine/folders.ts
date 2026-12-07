import type { ConfigReadError } from "@effected/config-file";
import type { Access, OkfitConfig } from "@okfit/core";
import type { Context, PlatformError } from "effect";
import { Effect, Equal, FileSystem, Option, Path, Result } from "effect";
import { provideConfig } from "../config/layer.js";
import { localConfigPath } from "../config/local.js";
import type { ProjectConfigFile } from "../config/resolve.js";
import {
	projectFilePathOf,
	readLocalConfigFile,
	readProjectConfigFile,
	resolveProjectConfigFrom,
} from "../config/resolve.js";
import type { BundleEntry, ConfigReader } from "../config/set.js";
import { BundleSetConfigError, isNotFound, resolveBundleSetWith } from "../config/set.js";
import type { ConfigPathNotFoundError } from "../errors.js";
import { ConfigMalformedError } from "../errors.js";
import type { FactFailure } from "../facts/errors.js";
import type { Change, FactGraph, Source } from "../facts/FactGraph.js";
import { set } from "../facts/FactGraph.js";
import type { RenderedDiagnostic } from "../render/sort.js";
import type { StepResult } from "./bundleStep.js";
import type { ConfigDelta, ConfigFilesShape, ConfigRole, Rejection, SourceState } from "./configFiles.js";
import { makeConfigFiles } from "./configFiles.js";
import type { BundleSources, FolderServices } from "./Engine.js";
import type { BundleInputs, EngineBundle, EngineChange, FolderError, FolderInput, FolderState } from "./events.js";
import { rejectionDiagnostics } from "./render.js";
import { sameOption } from "./same.js";

/**
 * What the folders component takes from the engine that holds it.
 *
 * @internal
 */
export interface FoldersEnv {
	readonly facts: FactGraph;
	/** The services a resolution runs over: the real filesystem, never the overlay. */
	readonly context: Context.Context<FolderServices>;
	readonly path: Path.Path;
	readonly migrationTarget: string | undefined;
	/** The two sources a bundle root owns, created on first use. */
	readonly sourcesOf: (root: string) => BundleSources;
	/** Whether a pin owns the root's inputs. */
	readonly isPinned: (root: string) => boolean;
	readonly resultOf: (root: string) => Option.Option<StepResult>;
}

/** What one event does to the config files on record, applied in the event's one apply turn. */
type ConfigAction =
	| {
			readonly _tag: "accept";
			readonly role: ConfigRole;
			readonly path: string;
			readonly text: string;
			readonly value: OkfitConfig;
	  }
	| {
			readonly _tag: "reject";
			readonly role: ConfigRole;
			readonly path: string;
			readonly text: string;
			readonly message: string;
			readonly cause: unknown;
	  }
	| { readonly _tag: "remove"; readonly path: string };

/** The files one folder's resolution read: the config files it answers for. */
interface FolderRecord {
	/** The project file in force, and the local override beside it: the consumer's own files. */
	readonly project: Option.Option<string>;
	readonly local: Option.Option<string>;
	/** The files of the set (checkout roots, bundles' own) that the set resolver read, after it placed them. */
	readonly reads: ReadonlySet<string>;
}

const pathsOf = (record: FolderRecord): ReadonlySet<string> =>
	new Set([...Option.toArray(record.project), ...Option.toArray(record.local), ...record.reads]);

/** What resolving one folder came to: the state, the record behind it, and the project file it was resolved from. */
interface SettledFolder {
	readonly state: FolderState;
	readonly record: FolderRecord;
	readonly lastProject: Option.Option<ProjectConfigFile>;
}

/**
 * The folders an event resolved and the changes it makes to what is on record; plain data, applied in one turn. A
 * plan holds no effect, so one that is dropped (an interrupted event) leaves the component as it was.
 *
 * @internal
 */
export interface FolderPlan {
	readonly added: ReadonlyMap<string, FolderInput>;
	readonly removed: ReadonlyArray<string>;
	readonly results: ReadonlyMap<string, SettledFolder>;
	readonly actions: ReadonlyArray<ConfigAction>;
}

/** The plan of an event that holds no folder or config change. @internal */
export const NO_PLAN: FolderPlan = { added: new Map(), removed: [], results: new Map(), actions: [] };

/**
 * What applying a plan leaves for the event: the batch of changes, the roots whose facts must be forgotten, and what
 * the event did.
 *
 * @internal
 */
export interface FolderCommit {
	readonly changes: ReadonlyArray<Change>;
	/** Roots whose result this commit clears: their derived facts are dropped once the batch has landed. */
	readonly retired: ReadonlyArray<string>;
	readonly folders: ReadonlyMap<string, FolderState>;
	readonly delta: ConfigDelta;
	/** Drops the facts of config files that left the record; call it after the batch has landed. */
	readonly afterCommit: () => void;
}

/**
 * The folder component of an engine: which project folders are known, what each resolves to from last good config
 * values, and the bundle roots they reach.
 *
 * @remarks
 * Two phases. `resolve` reads the disk (never the overlay, and git through the set resolver) and holds no lock but the
 * step queue's; it touches no state the graph or a query reads, and answers a plain {@link FolderPlan}. `commit` is
 * synchronous and runs in the event's apply turn: it applies the plan's config actions, drains the config files once,
 * and answers the changes of the event's one batch.
 *
 * The text of a mounted bundle's rejection quotes another repository's config: it is held unsanitised, and a front end
 * sanitises it where it places it.
 *
 * @internal
 */
export interface FoldersShape {
	readonly resolve: (changes: ReadonlyArray<EngineChange>) => Effect.Effect<FolderPlan>;
	readonly commit: (plan: FolderPlan) => FolderCommit;
	readonly folder: (key: string) => Option.Option<FolderState>;
	/** Every root a folder reaches, in the order first reached. */
	readonly reached: () => ReadonlyArray<EngineBundle>;
	/** A pin on `root` ended: takes the root back for the folders that reach it. `true` when one does. */
	readonly adopt: (root: string) => boolean;
	/** Every config file on record. */
	readonly configStates: () => ReadonlyArray<SourceState>;
	/**
	 * What the rejection of a config file reads as: its one diagnostic while a last good value is in force, none
	 * otherwise. Quotes the file's own content, so a mounted bundle's is untrusted text.
	 */
	readonly rejectionDiagnostics: (file: string) => Result.Result<ReadonlyArray<RenderedDiagnostic>, FactFailure>;
}

/** Whether a change belongs to the folders component. */
export const isFolderChange = (change: EngineChange): boolean =>
	change._tag === "FolderAdded" ||
	change._tag === "FolderRemoved" ||
	change._tag === "ConfigChanged" ||
	change._tag === "ConfigRemoved";

// -- one folder's resolution ------------------------------------------------------------------------------------------

type DiscoveryError = ConfigReadError | ConfigPathNotFoundError | ConfigMalformedError | PlatformError.PlatformError;
type Discovery = Result.Result<Option.Option<ProjectConfigFile>, DiscoveryError>;

type Decoded =
	| { readonly ok: true; readonly value: OkfitConfig }
	| { readonly ok: false; readonly error: ConfigMalformedError };

/** What one of the consumer's own config files (the project file, its local override) said about itself. */
interface Verdict {
	readonly role: "project" | "local";
	readonly path: string;
	readonly decoded: Decoded;
	/**
	 * The text this read can be recorded under: `Some` for a read of text that is new, or that has a rejection on record;
	 * `None` when the text is already on record, or the file moved while it was read (so nothing from the read is
	 * recorded).
	 */
	readonly text: Option.Option<string>;
	/** Decodes, and is accepted only if the set it makes can exist. */
	readonly tentative: boolean;
}

interface ProjectVerdict extends Verdict {
	readonly file: Option.Option<ProjectConfigFile>;
}

/** What discovery answered for one file. */
interface ProjectAnswer {
	readonly decoded: Decoded;
	readonly file: Option.Option<ProjectConfigFile>;
}

interface Prior {
	readonly state: Option.Option<FolderState>;
	readonly lastProject: Option.Option<ProjectConfigFile>;
}

/**
 * Reads `file`'s text: `None` when the file is not there. Any other failure fails the effect.
 */
const textOf = (file: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		return yield* fs.readFileString(file).pipe(
			Effect.map(Option.some),
			Effect.catchIf(isNotFound, () => Effect.succeed(Option.none<string>())),
		);
	});

/**
 * Runs `decode` between two reads of `file`: the text it decoded, when both reads agree, and `None` when the file
 * moved (or went) meanwhile, so a decode of one text is never recorded under another.
 */
const settled = <A, R>(file: string, decode: Effect.Effect<A, never, R>) =>
	Effect.gen(function* () {
		const before = yield* textOf(file);
		const answer = yield* decode;
		const after = yield* textOf(file);
		const text =
			Option.isSome(before) && Option.isSome(after) && before.value === after.value ? before : Option.none<string>();
		return { answer, text };
	});

const bad = (error: ConfigMalformedError): Decoded => ({ ok: false, error });

/**
 * Resolves one folder from the last good values of its config files. Every failure that is not a rejection is the
 * effect's failure; a rejection is an action on the record, and the folder falls back to last good values.
 */
const resolveFolder = (
	configFiles: ConfigFilesShape,
	input: FolderInput,
	prior: Prior,
): Effect.Effect<
	{ readonly settled: Option.Option<SettledFolder>; readonly actions: ReadonlyArray<ConfigAction> },
	never,
	FolderServices
> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const resolveInput = input.resolve;
		const absolute = (file: string) => path.resolve(resolveInput.cwd, file);
		const reads = new Set<string>();
		const reader: ConfigReader = (file) => {
			reads.add(file);
			return configFiles.read("bundle", file);
		};
		const actions: Array<ConfigAction> = [];
		const discover = readProjectConfigFile.pipe(
			provideConfig({ explicitConfigPath: resolveInput.explicitConfigPath, discoveryCwd: input.discoveryCwd }),
		);

		/** Whether the text of `file` is new or has a rejection on record; `text` is what a record of it would use. */
		const examine = <A>(file: string, first: Option.Option<A>, run: Effect.Effect<A, never, FolderServices>) =>
			Effect.gen(function* () {
				const rejection = configFiles.rejection(file);
				if (!(yield* configFiles.differs(file))) {
					return {
						answer: Option.isSome(first) ? first.value : yield* run,
						text: Option.map(rejection, (r) => r.text),
					};
				}
				return yield* settled(file, run);
			});

		const rejectIfBad = (verdict: Verdict) => {
			if (!verdict.decoded.ok && Option.isSome(verdict.text)) {
				const { error } = verdict.decoded;
				actions.push({
					_tag: "reject",
					role: verdict.role,
					path: verdict.path,
					text: verdict.text.value,
					message: error.message,
					cause: error.cause,
				});
			}
		};

		let projectVerdict: ProjectVerdict | undefined;
		let localVerdict: Verdict | undefined;
		const recordNow = (): FolderRecord => ({
			project: Option.fromNullishOr(projectVerdict?.path),
			local: Option.fromNullishOr(localVerdict?.path),
			reads,
		});

		const body = Effect.gen(function* () {
			// 1. The project file.
			const probe: Discovery = yield* Effect.result(discover);
			const malformed =
				Result.isFailure(probe) && probe.failure instanceof ConfigMalformedError ? probe.failure : undefined;
			if (Result.isFailure(probe) && malformed === undefined) return yield* Effect.fail(probe.failure);
			/** What discovery answered for the file at `at`; `None` when it answered for another file, or for none. */
			const projectAnswer = (found: Discovery, at: string): Option.Option<ProjectAnswer> => {
				if (Result.isSuccess(found)) {
					const file = found.success;
					return Option.isSome(file) && absolute(file.value.path) === at
						? Option.some({ decoded: { ok: true, value: file.value.value }, file })
						: Option.none();
				}
				const { failure } = found;
				return failure instanceof ConfigMalformedError && absolute(failure.path) === at
					? Option.some({ decoded: bad(failure), file: Option.none() })
					: Option.none();
			};
			const projectAt: Option.Option<string> =
				malformed !== undefined
					? Option.some(absolute(malformed.path))
					: Result.isSuccess(probe)
						? Option.map(probe.success, (file) => absolute(file.path))
						: Option.none();
			if (Option.isSome(projectAt)) {
				const at = projectAt.value;
				const first = projectAnswer(probe, at);
				const examined = yield* examine(at, Option.some<Discovery>(probe), Effect.result(discover));
				// A decode that found another file, or none, under a changed file is a file that moved: the first read stands.
				const second = projectAnswer(examined.answer, at);
				const mine = Option.isSome(second) ? second : first;
				const text = Option.isSome(second) ? examined.text : Option.none<string>();
				if (Option.isSome(mine)) {
					projectVerdict = {
						role: "project",
						path: at,
						decoded: mine.value.decoded,
						text,
						tentative: mine.value.decoded.ok && Option.isSome(text),
						file: mine.value.file,
					};
					rejectIfBad(projectVerdict);
				}
			}

			/**
			 * What is in force for a file: its decode when that is good and either not yet judged or the only value there is,
			 * else the last good value. `demoted`: the set the decode makes cannot exist, so the decode does not count.
			 */
			const inForce = (verdict: Verdict, demoted: boolean): Option.Option<OkfitConfig> => {
				const good = configFiles.lastGood(verdict.path);
				const { decoded } = verdict;
				return decoded.ok && !demoted && (verdict.tentative || Option.isNone(good)) ? Option.some(decoded.value) : good;
			};
			const fallbackProject = (): Option.Option<ProjectConfigFile> =>
				Option.map(prior.lastProject, (last) => ({
					...last,
					value: Option.getOrElse(configFiles.lastGood(absolute(last.path)), () => last.value),
				}));
			const projectFile = (demoted: boolean): Option.Option<ProjectConfigFile> => {
				const verdict = projectVerdict;
				if (verdict === undefined) return Option.none();
				const value = inForce(verdict, demoted);
				return verdict.decoded.ok && Option.isSome(verdict.file) && Option.isSome(value)
					? Option.some({ ...verdict.file.value, value: value.value })
					: fallbackProject();
			};
			const localFile = (demoted: boolean): Option.Option<{ readonly path: string; readonly value: OkfitConfig }> => {
				const verdict = localVerdict;
				return verdict === undefined
					? Option.none()
					: Option.map(inForce(verdict, demoted), (value) => ({ path: verdict.path, value }));
			};

			// Without a last good project file there is nothing to fall back to: the folder fails with today's error.
			const projectFailure = (): Option.Option<ConfigMalformedError> => {
				const decoded = projectVerdict?.decoded;
				return decoded !== undefined && !decoded.ok && Option.isNone(projectFile(false))
					? Option.some(decoded.error)
					: Option.none();
			};

			// 2. The local override beside the project file in force.
			const projectPath = projectFilePathOf(resolveInput, projectFile(false), path);
			if (projectPath !== undefined && resolveInput.noLocal !== true) {
				const at = localConfigPath(projectPath);
				if (yield* fs.exists(at)) {
					const examined = yield* examine(at, Option.none(), Effect.result(readLocalConfigFile(projectPath)));
					const { answer } = examined;
					if (Result.isSuccess(answer)) {
						if (Option.isSome(answer.success)) {
							localVerdict = {
								role: "local",
								path: at,
								decoded: { ok: true, value: answer.success.value.value },
								text: examined.text,
								tentative: Option.isSome(examined.text),
							};
						}
					} else if (answer.failure instanceof ConfigMalformedError) {
						const { failure } = answer;
						if (failure.path === at) {
							localVerdict = {
								role: "local",
								path: at,
								decoded: bad(failure),
								text: examined.text,
								tentative: false,
							};
							rejectIfBad(localVerdict);
						} else if (failure.path === projectPath) {
							// The merged decode blames the project file. A project file already rejected keeps its rejection; a
							// project file that decoded alone is rejected for what the merge says. The local file is not
							// rejected: its last good value stays.
							localVerdict = { role: "local", path: at, decoded: bad(failure), text: Option.none(), tentative: false };
							if (projectVerdict?.decoded.ok === true) {
								const text = Option.isSome(projectVerdict.text)
									? projectVerdict.text
									: yield* textOf(projectVerdict.path);
								projectVerdict = { ...projectVerdict, decoded: bad(failure), text, tentative: false };
								rejectIfBad(projectVerdict);
							}
						} else {
							return yield* Effect.fail(failure);
						}
					} else {
						return yield* Effect.fail(answer.failure);
					}
				}
			}
			const verdicts = [projectVerdict, localVerdict].filter((verdict): verdict is Verdict => verdict !== undefined);
			const resolved = (state: FolderState, project: Option.Option<ProjectConfigFile>): SettledFolder => ({
				state,
				record: recordNow(),
				lastProject: project,
			});
			const failed = (error: FolderError): SettledFolder => ({
				state: { _tag: "Failed", error },
				record: recordNow(),
				lastProject: prior.lastProject,
			});

			const attempt = (
				project: Option.Option<ProjectConfigFile>,
				local: Option.Option<{ readonly path: string; readonly value: OkfitConfig }>,
			) =>
				Effect.gen(function* () {
					const config = yield* resolveProjectConfigFrom(resolveInput, project, local);
					return { resolved: config, set: yield* resolveBundleSetWith(config, reader) };
				});

			const missing = projectFailure();
			if (Option.isSome(missing)) return failed(missing.value);

			// 3. The set the files in force describe.
			const project = projectFile(false);
			const first = yield* Effect.result(attempt(project, localFile(false)));
			if (Result.isSuccess(first)) {
				for (const verdict of verdicts) {
					if (verdict.decoded.ok && verdict.tentative && Option.isSome(verdict.text)) {
						actions.push({
							_tag: "accept",
							role: verdict.role,
							path: verdict.path,
							text: verdict.text.value,
							value: verdict.decoded.value,
						});
					}
				}
				return resolved({ _tag: "Resolved", ...first.success }, project);
			}
			if (!(first.failure instanceof BundleSetConfigError)) return yield* Effect.fail(first.failure);

			// 4. A set that cannot exist: the files whose text is new are rejected whole, and the last good values stand.
			const error = first.failure;
			const changedFiles = verdicts.filter((verdict) => verdict.tentative && Option.isSome(verdict.text));
			if (changedFiles.length === 0) return failed(error);
			for (const verdict of changedFiles) {
				if (Option.isSome(verdict.text)) {
					actions.push({
						_tag: "reject",
						role: verdict.role,
						path: verdict.path,
						text: verdict.text.value,
						message: error.message,
						cause: error,
					});
				}
			}
			const demotedProject = changedFiles.some((verdict) => verdict.role === "project");
			const fallback = projectFile(demotedProject);
			if (demotedProject && Option.isNone(fallback)) return failed(error);
			const second = yield* Effect.result(
				attempt(fallback, localFile(changedFiles.some((verdict) => verdict.role === "local"))),
			);
			if (Result.isSuccess(second)) return resolved({ _tag: "Resolved", ...second.success }, fallback);
			if (second.failure instanceof BundleSetConfigError) return failed(second.failure);
			return yield* Effect.fail(second.failure);
		});

		const done = yield* Effect.result(body);
		if (Result.isSuccess(done)) return { settled: Option.some(done.success), actions };
		// 5. Not a rejection: a folder that was resolved stays as it was, one that was not fails with the error.
		const stays = Option.isSome(prior.state) && prior.state.value._tag === "Resolved";
		return {
			settled: stays
				? Option.none()
				: Option.some<SettledFolder>({
						state: { _tag: "Failed", error: done.failure },
						record: recordNow(),
						lastProject: prior.lastProject,
					}),
			actions,
		};
	});

// -- the component -----------------------------------------------------------------------------------------------------

/** One bundle root as the folders reach it. */
interface Reach {
	readonly root: string;
	readonly folders: Array<string>;
	/** The first entry any folder holds for the root. */
	readonly entry: BundleEntry;
	/** The first entry that is `present`: the one a folder bundle's inputs are built from. */
	readonly present: Option.Option<BundleEntry>;
	access: Access;
}

/**
 * Builds the folders component of an engine. Every mutable value here is written only in `commit`, which runs in the
 * event's apply turn, under the step queue; `resolve` reads them under the step queue alone.
 *
 * @internal
 */
export const makeFolders = (env: FoldersEnv): FoldersShape => {
	const { facts, path } = env;
	const configFiles = makeConfigFiles();

	/** The folders by key, in the order they were added. */
	const inputs = new Map<string, FolderInput>();
	const states = new Map<string, FolderState>();
	const records = new Map<string, FolderRecord>();
	const lastProjects = new Map<string, ProjectConfigFile>();
	/** The roots whose inputs the folders set: a root a pin owns is never in it. */
	const owned = new Set<string>();

	const folderSources = new Map<string, Source<Option.Option<FolderState>>>();
	const configSources = new Map<string, Source<Option.Option<OkfitConfig>>>();
	const rejectionSources = new Map<string, Source<Option.Option<Rejection>>>();
	const sourceIn = <A>(held: Map<string, Source<Option.Option<A>>>, name: string, key: string) => {
		const found = held.get(key);
		if (found !== undefined) return found;
		const created = facts.source<Option.Option<A>>(name, Option.none(), { equals: sameOption });
		held.set(key, created);
		return created;
	};
	const folderSource = (key: string) => sourceIn(folderSources, `folder:${key}`, key);
	const configSource = (file: string) => sourceIn(configSources, `config:${file}`, file);
	const rejectionSource = (file: string) => sourceIn(rejectionSources, `rejection:${file}`, file);

	const diagnostics = facts.family<ReadonlyArray<RenderedDiagnostic>>("rejectionDiagnostics", (key) => {
		const source = rejectionSources.get(key);
		if (source === undefined) throw new Error(`no rejection source for "${key}"`);
		return (read) => rejectionDiagnostics(read(source));
	});

	/** Every root the folders reach, in the order first reached, with the folders and the narrowest access. */
	const reach = (): Map<string, Reach> => {
		const reached = new Map<string, Reach>();
		for (const key of inputs.keys()) {
			const state = states.get(key);
			if (state === undefined || state._tag !== "Resolved") continue;
			for (const entry of state.set.bundles) {
				const root = path.resolve(entry.root);
				const held = reached.get(root);
				if (held === undefined) {
					reached.set(root, {
						root,
						folders: [key],
						entry,
						present: entry.state === "present" ? Option.some(entry) : Option.none(),
						access: entry.access,
					});
					continue;
				}
				if (!held.folders.includes(key)) held.folders.push(key);
				if (entry.access === "read") held.access = "read";
				if (Option.isNone(held.present) && entry.state === "present") {
					reached.set(root, { ...held, present: Option.some(entry) });
				}
			}
		}
		return reached;
	};

	const inputsFrom = (root: string, entry: BundleEntry): BundleInputs => ({
		root,
		projectRoot: entry.projectRoot,
		config: entry.config,
		profile: entry.profile,
		configPath: entry.configPath,
		migrationTarget: env.migrationTarget,
		checkout: entry.checkout,
	});

	const resolve: FoldersShape["resolve"] = (changes) => {
		if (!changes.some(isFolderChange)) return Effect.succeed(NO_PLAN);
		return Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const working = new Map(inputs);
			const added = new Map<string, FolderInput>();
			const removed = new Set<string>();
			const targets = new Set<string>();
			const configEvents: Array<{ readonly path: string; readonly gone: boolean }> = [];
			for (const change of changes) {
				switch (change._tag) {
					case "FolderAdded": {
						const key = path.resolve(change.folder.folder);
						const folder = { ...change.folder, folder: key };
						working.set(key, folder);
						added.set(key, folder);
						removed.delete(key);
						targets.add(key);
						break;
					}
					case "FolderRemoved": {
						const key = path.resolve(change.folder);
						working.delete(key);
						added.delete(key);
						targets.delete(key);
						if (inputs.has(key)) removed.add(key);
						break;
					}
					case "ConfigChanged":
						configEvents.push({ path: path.resolve(change.path), gone: false });
						break;
					case "ConfigRemoved":
						configEvents.push({ path: path.resolve(change.path), gone: true });
						break;
					default:
						break;
				}
			}

			// Which folders a config event resolves. A path no folder has on record may be a file that now outranks one: every
			// folder resolves again, through discovery. A project or local file is the consumer's own, so its text is read to
			// see whether it moved; a mounted bundle's file is never read here, only by the set resolver once it has placed it.
			const settledPaths = new Map<string, boolean>();
			const worth = (file: string): Effect.Effect<boolean, never, FileSystem.FileSystem> => {
				const known = settledPaths.get(file);
				if (known !== undefined) return Effect.succeed(known);
				return Effect.gen(function* () {
					const onRecord = configFiles.states().some((state) => state.path === file);
					const result = !onRecord || (yield* configFiles.differs(file));
					if (result && !(yield* fs.exists(file))) configFiles.remove(file);
					settledPaths.set(file, result);
					return result;
					// A file that cannot be read is a file to resolve again: the resolution says why.
				}).pipe(Effect.catch(() => Effect.succeed(true)));
			};
			for (const event of configEvents) {
				if (event.gone) configFiles.remove(event.path);
				const holders: Array<{ readonly key: string; readonly own: boolean }> = [];
				for (const key of working.keys()) {
					const record = records.get(key);
					if (record === undefined || !pathsOf(record).has(event.path)) continue;
					const own =
						Option.exists(record.project, (file) => file === event.path) ||
						Option.exists(record.local, (file) => file === event.path);
					holders.push({ key, own });
				}
				if (holders.length === 0) {
					for (const key of working.keys()) targets.add(key);
					continue;
				}
				for (const { key, own } of holders) {
					if (event.gone || !own || (yield* worth(event.path))) targets.add(key);
				}
			}

			const results = new Map<string, SettledFolder>();
			const actions: Array<ConfigAction> = [];
			for (const [key, folder] of working) {
				if (!targets.has(key)) continue;
				const answer = yield* resolveFolder(configFiles, folder, {
					state: Option.fromNullishOr(states.get(key)),
					lastProject: Option.fromNullishOr(lastProjects.get(key)),
				});
				actions.push(...answer.actions);
				if (Option.isSome(answer.settled)) results.set(key, answer.settled.value);
			}

			// A file no folder reads any more leaves the record.
			const left = new Map(records);
			for (const key of removed) left.delete(key);
			for (const [key, settled] of results) left.set(key, settled.record);
			const inUse = new Set([...left.values()].flatMap((record) => [...pathsOf(record)]));
			const was = [...removed, ...results.keys()].flatMap((key) => {
				const record = records.get(key);
				return record === undefined ? [] : [...pathsOf(record)];
			});
			for (const file of new Set(was)) if (!inUse.has(file)) actions.push({ _tag: "remove", path: file });

			return { added, removed: [...removed], results, actions } satisfies FolderPlan;
		}).pipe(Effect.provideContext(env.context));
	};

	const commit: FoldersShape["commit"] = (plan) => {
		const changes: Array<Change> = [];
		const resolvedNow = new Map<string, FolderState>();

		for (const action of plan.actions) {
			switch (action._tag) {
				case "accept":
					configFiles.accept(action.role, action.path, action.text, action.value);
					break;
				case "reject":
					configFiles.reject(action.role, action.path, action.text, action.message, action.cause);
					break;
				case "remove":
					configFiles.remove(action.path);
					break;
			}
		}
		const delta = configFiles.drain();

		for (const key of plan.removed) {
			inputs.delete(key);
			states.delete(key);
			records.delete(key);
			lastProjects.delete(key);
			changes.push(set(folderSource(key), Option.none()));
		}
		for (const [key, folder] of plan.added) inputs.set(key, folder);
		for (const [key, settled] of plan.results) {
			if (!inputs.has(key)) continue;
			states.set(key, settled.state);
			records.set(key, settled.record);
			if (Option.isSome(settled.lastProject)) lastProjects.set(key, settled.lastProject.value);
			else lastProjects.delete(key);
			resolvedNow.set(key, settled.state);
			changes.push(set(folderSource(key), Option.some(settled.state)));
		}

		// Every file the event touched is read back as it is on record now, so the graph holds what the record holds.
		const touched = [...new Set([...delta.accepted, ...delta.rejected, ...delta.removed])];
		for (const file of touched) {
			const good = configFiles.lastGood(file);
			changes.push(
				set(configSource(file), good),
				set(rejectionSource(file), Option.isSome(good) ? configFiles.rejection(file) : Option.none()),
			);
		}

		// The roots: a root a pin owns keeps its pin; any other root a folder reaches takes the inputs of its entry, and a
		// root no folder reaches any more loses its inputs and its result.
		for (const root of owned) if (env.isPinned(root)) owned.delete(root);
		const reached = reach();
		const retired: Array<string> = [];
		for (const [root, held] of reached) {
			if (env.isPinned(root) || Option.isNone(held.present)) continue;
			const sources = env.sourcesOf(root);
			const next = inputsFrom(root, held.present.value);
			const current = facts.current(sources.inputs);
			owned.add(root);
			if (Option.isSome(current) && Equal.equals(current.value, next)) continue;
			changes.push(set(sources.inputs, Option.some(next)));
		}
		for (const root of [...owned]) {
			const held = reached.get(root);
			if (held !== undefined && Option.isSome(held.present)) continue;
			owned.delete(root);
			const sources = env.sourcesOf(root);
			changes.push(set(sources.inputs, Option.none()), set(sources.result, Option.none()));
			retired.push(root);
		}

		return {
			changes,
			retired,
			folders: resolvedNow,
			delta,
			afterCommit: () => {
				for (const file of delta.removed) diagnostics.remove(file);
			},
		};
	};

	return {
		resolve,
		commit,
		folder: (key) => Option.fromNullishOr(states.get(path.resolve(key))),
		reached: () =>
			[...reach().values()].map((held) => ({
				root: held.root,
				folders: held.folders,
				access: held.access,
				entry: Option.some(held.entry),
				loaded: Option.isSome(env.resultOf(held.root)),
			})),
		adopt: (root) => {
			const held = reach().get(root);
			if (held === undefined || Option.isNone(held.present)) return false;
			owned.add(root);
			return true;
		},
		configStates: () => configFiles.states(),
		rejectionDiagnostics: (file) =>
			rejectionSources.has(file) ? facts.get(diagnostics.get(file)) : Result.succeed([]),
	};
};
