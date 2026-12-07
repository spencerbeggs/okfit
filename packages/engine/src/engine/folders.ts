import type { Access, OkfitConfig } from "@okfit/core";
import type { Context, Path } from "effect";
import { Effect, Equal, FileSystem, Option, Result } from "effect";
import type { ProjectConfigFile } from "../config/resolve.js";
import type { BundleEntry } from "../config/set.js";
import type { FactFailure } from "../facts/errors.js";
import type { Change, FactGraph, Source } from "../facts/FactGraph.js";
import { set } from "../facts/FactGraph.js";
import type { RenderedDiagnostic } from "../render/sort.js";
import type { StepResult } from "./bundleStep.js";
import type { ConfigDelta, Rejection, SourceState } from "./configFiles.js";
import { makeConfigFiles } from "./configFiles.js";
import type { BundleSources, FolderServices } from "./Engine.js";
import type { BundleInputs, EngineBundle, EngineChange, FolderInput, FolderState } from "./events.js";
import { rejectionDiagnostics } from "./render.js";
import type { ConfigAction, FolderRecord, SettledFolder } from "./resolveFolder.js";
import { pathsOf, resolveFolder } from "./resolveFolder.js";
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
 * step queue's, and answers a plain {@link FolderPlan}. It does write the config record, under the queue only: the set
 * resolver's reader accepts or rejects each bundle file the moment it decodes it, and a vanished file leaves the record.
 * Nothing but `commit` publishes that record. `commit` is synchronous and runs in the event's apply turn: it applies the
 * plan's config actions, drains the config files once, answers the changes of the event's one batch, and takes the
 * snapshot of the record that `configStates` serves, so every query answers from one committed moment. The folders'
 * own maps are written in `commit` alone.
 *
 * A known edge: a resolution that is interrupted or dies leaves what it wrote to the record. The next event that holds a
 * folder or config change drains it, so that event reports `accepted`, `rejected` and `decoded` for files it did not
 * touch; the reader's contract (it records on the spot) is what makes this so.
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
	/**
	 * The folder and entry each folder bundle's inputs are built from, by root: the first `present` entry any folder
	 * holds for it. A root only a pin names, or that no folder holds present, is absent.
	 */
	readonly owners: () => ReadonlyMap<string, FolderOwner>;
	/** A pin on `root` ended: takes the root back for the folders that reach it. `true` when one does. */
	readonly adopt: (root: string) => boolean;
	/** Every config file on record as the last commit left it. */
	readonly configStates: () => ReadonlyArray<SourceState>;
	/**
	 * What the rejection of a config file reads as: its one diagnostic while a last good value is in force, none
	 * otherwise. Quotes the file's own content, so a mounted bundle's is untrusted text.
	 */
	readonly rejectionDiagnostics: (file: string) => Result.Result<ReadonlyArray<RenderedDiagnostic>, FactFailure>;
}

/**
 * Where a folder bundle's inputs come from.
 *
 * @internal
 */
export interface FolderOwner {
	readonly folder: string;
	readonly entry: BundleEntry;
}

/** Whether a change belongs to the folders component. */
export const isFolderChange = (change: EngineChange): boolean =>
	change._tag === "FolderAdded" ||
	change._tag === "FolderRemoved" ||
	change._tag === "ConfigChanged" ||
	change._tag === "ConfigRemoved";

// -- the component -----------------------------------------------------------------------------------------------------

/** One bundle root as the folders reach it. */
interface Reach {
	readonly root: string;
	readonly folders: Array<string>;
	/** The first entry any folder holds for the root. */
	readonly entry: BundleEntry;
	/** The first entry that is `present`: the one a folder bundle's inputs are built from. */
	readonly present: Option.Option<BundleEntry>;
	/** The folder that entry belongs to. */
	readonly presentIn: Option.Option<string>;
	access: Access;
}

/**
 * Builds the folders component of an engine. Every mutable value here is written only in `commit`, which runs in the
 * event's apply turn, under the step queue; `resolve` reads them under the step queue alone. The one exception is the
 * config record behind `configFiles`, which `resolve` writes under the queue and `commit` publishes.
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
	/** The config record as the last commit left it: what `configStates` answers, whatever a resolution has read since. */
	let committedStates: ReadonlyArray<SourceState> = [];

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
						presentIn: entry.state === "present" ? Option.some(key) : Option.none(),
						access: entry.access,
					});
					continue;
				}
				if (!held.folders.includes(key)) held.folders.push(key);
				if (entry.access === "read") held.access = "read";
				if (Option.isNone(held.present) && entry.state === "present") {
					reached.set(root, { ...held, present: Option.some(entry), presentIn: Option.some(key) });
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

			// A file no folder holds any more leaves the record: one a folder stopped reading, and one only a failed attempt, or
			// a resolution that left its folder as it was, read.
			const left = new Map(records);
			for (const key of removed) left.delete(key);
			for (const [key, settled] of results) left.set(key, settled.record);
			const inUse = new Set([...left.values()].flatMap((record) => [...pathsOf(record)]));
			for (const { path: file } of configFiles.states())
				if (!inUse.has(file)) actions.push({ _tag: "remove", path: file });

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
		const drained = configFiles.drain();
		// What the event reports is its net effect on the record: a file read in the event and pruned in it (an attempt's
		// read that no folder holds) was never there as far as the event's reader can tell.
		const live = new Set(configFiles.states().map((state) => state.path));
		const before = new Set(committedStates.map((state) => state.path));
		const delta: ConfigDelta = {
			accepted: drained.accepted.filter((file) => live.has(file)),
			rejected: drained.rejected.filter((file) => live.has(file)),
			decoded: drained.decoded,
			removed: drained.removed.filter((file) => before.has(file)),
		};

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
			records.set(key, settled.record);
			if (Option.isSome(settled.lastProject)) lastProjects.set(key, settled.lastProject.value);
			else lastProjects.delete(key);
			// A resolution that came to the state already in force keeps its object and publishes nothing.
			if (states.get(key) === settled.state) continue;
			states.set(key, settled.state);
			resolvedNow.set(key, settled.state);
			changes.push(set(folderSource(key), Option.some(settled.state)));
		}

		// Every file the event touched is read back as it is on record now, so the graph holds what the record holds.
		const touched = [...new Set([...drained.accepted, ...drained.rejected, ...drained.removed])];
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

		// What every query answers from until the next commit: the config record as it stands now.
		committedStates = configFiles.states();

		return {
			changes,
			retired,
			folders: resolvedNow,
			delta,
			afterCommit: () => {
				for (const file of drained.removed) diagnostics.remove(file);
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
		owners: () => {
			const owners = new Map<string, FolderOwner>();
			for (const [root, held] of reach()) {
				if (Option.isSome(held.present) && Option.isSome(held.presentIn)) {
					owners.set(root, { folder: held.presentIn.value, entry: held.present.value });
				}
			}
			return owners;
		},
		adopt: (root) => {
			const held = reach().get(root);
			if (held === undefined || Option.isNone(held.present)) return false;
			owned.add(root);
			return true;
		},
		configStates: () => committedStates,
		rejectionDiagnostics: (file) =>
			rejectionSources.has(file) ? facts.get(diagnostics.get(file)) : Result.succeed([]),
	};
};
