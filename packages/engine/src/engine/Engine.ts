import type { Git } from "@effected/git";
import type { BundleLoadError, LinkGraph, LoadedBundle } from "@okfit/core";
import { Bundle, Graph } from "@okfit/core";
import type { ConceptSignal, GitHistory } from "@okfit/profiles";
import type { DateTime, Graph as EffectGraph, PlatformError, Scope } from "effect";
import { Effect, FileSystem, Option, Path, Result, Semaphore } from "effect";
import type { Digest } from "effect/crypto";
import type { Change, Recomputed, Source } from "../facts/FactGraph.js";
import { make as makeFactGraph, set } from "../facts/FactGraph.js";
import type { SnapshotNode } from "../facts/snapshot.js";
import type { MigrationFixKind } from "../migrate/findings.js";
import { readsOlderThan } from "../migrate/findings.js";
import type { MigrationFixPlan } from "../migrate/fix.js";
import { planMigrationFixes } from "../migrate/fix.js";
import { OverlayDocuments, makeOverlayFileSystem } from "../overlay/layer.js";
import type { RenderedDiagnostic } from "../render/sort.js";
import type { DiagnosticsByFile } from "../session/diff.js";
import { diffDiagnostics, groupByFile } from "../session/diff.js";
import type { ReferenceContext } from "../validate/references.js";
import type { RunResult } from "../validate/run.js";
import type { StepResult } from "./bundleStep.js";
import { bundleStep } from "./bundleStep.js";
import type { BundleInputs, BundleOutcome, EngineEvent, EventOutcome } from "./events.js";
import { renderDiagnostics } from "./render.js";

/**
 * What the engine is built with.
 *
 * @internal
 */
export interface EngineOptions {
	/** Run the git-backed untracked-resource lint on the `full` tier. */
	readonly untracked: boolean;
	/** The migration target of every folder bundle; a pinned bundle carries its own. */
	readonly migrationTarget?: string;
}

/**
 * What the engine captures once, when it is built.
 *
 * @internal
 */
export type EngineServices = FileSystem.FileSystem | Path.Path | Git | GitHistory | Digest.Digest;

/**
 * The engine: sources and derived facts in one fact graph, every effectful step run outside it.
 *
 * @internal
 */
export interface EngineShape {
	/**
	 * Handles one event. Steps run one at a time, in arrival order, except that an event whose changes are all document
	 * changes (or none) and that validates nothing does not wait for a step in flight, so an editor's keystroke never
	 * waits for a validation. The changes of every event, on either path, are applied one event at a time in the order
	 * the events reach that point, and `EventOutcome.sequence` numbers them in that order. Never fails: a failure is a
	 * value on the outcome.
	 */
	readonly dispatch: (event: EngineEvent) => Effect.Effect<EventOutcome>;
	readonly bundle: (root: string) => Effect.Effect<Option.Option<LoadedBundle>>;
	readonly graph: (root: string) => Effect.Effect<Option.Option<LinkGraph>>;
	readonly signals: (root: string) => Effect.Effect<Option.Option<ReadonlyMap<string, ConceptSignal>>>;
	/**
	 * Every file's current diagnostics for a bundle, keyed by bundle-relative posix path (`""` is bundle-level). Like
	 * `result`, it reflects the last step that succeeded, not the bundle's current pin.
	 */
	readonly bundleDiagnostics: (root: string) => Effect.Effect<DiagnosticsByFile>;
	/**
	 * The last step result of a bundle, as `run` returned it. It reflects the last step that succeeded, not the
	 * bundle's current pin: a pin whose bundle has not been validated since leaves the earlier result in place.
	 */
	readonly result: (root: string) => Effect.Effect<Option.Option<RunResult>>;
	/** How many times the bundle's inputs have changed. */
	readonly configRevision: (root: string) => Effect.Effect<number>;
	/**
	 * Plans the safe migration fixes of one bundle toward its pinned `migrationTarget`, reading the open buffers rather
	 * than disk and waiting its turn in the event queue. `None` for a bundle that is not pinned, has no target, or does
	 * not read as older than it. Writes nothing.
	 */
	readonly planMigration: (
		root: string,
		options: {
			readonly files?: ReadonlyArray<string>;
			readonly only?: ReadonlyArray<MigrationFixKind>;
			readonly now: DateTime.Utc;
		},
	) => Effect.Effect<Option.Option<MigrationFixPlan>, PlatformError.PlatformError | BundleLoadError>;
	/** The live graph, for tests and debugging. */
	readonly snapshot: () => Effect.Effect<EffectGraph.DirectedGraph<SnapshotNode, "feeds">>;
}

/** The two sources one bundle owns. */
interface BundleSources {
	readonly inputs: Source<Option.Option<BundleInputs>>;
	readonly result: Source<Option.Option<StepResult>>;
}

/** What `apply` leaves for the rest of the event. */
interface Applied {
	readonly recomputed: ReadonlyArray<Recomputed>;
	/** The absolute path of every document this event opened, changed or closed, in order. */
	readonly touched: ReadonlyArray<string>;
}

/**
 * Two options are the same when both are `None` or both hold the very same value. A source holds a value that is
 * replaced whole, never edited, so a new value is a change and a new wrapper around the old one is not.
 */
const sameOption = <A>(previous: Option.Option<A>, next: Option.Option<A>): boolean =>
	Option.isSome(previous) ? Option.isSome(next) && previous.value === next.value : Option.isNone(next);

/**
 * An event whose changes are all document changes (an event with none counts) and that validates nothing. It touches
 * the overlay and the document source, and no step's result, so it can land while a step is in flight: that step reads
 * each file when it reaches it, and the next step reads the new text. It still takes its turn to apply its changes.
 */
const isBufferEdit = (event: EngineEvent): boolean =>
	event.validate === "none" &&
	event.changes.every(
		(change) =>
			change._tag === "DocumentOpened" || change._tag === "DocumentChanged" || change._tag === "DocumentClosed",
	);

/** Two values are the same when they are the same object. */
const identical = <A>(previous: A, next: A): boolean => previous === next;

/**
 * Builds an engine over one fact graph. The scope's finalizer disposes the graph.
 *
 * @internal
 */
export const make = (options: EngineOptions): Effect.Effect<EngineShape, never, EngineServices | Scope.Scope> =>
	Effect.gen(function* () {
		const path = yield* Path.Path;
		const underlying = yield* FileSystem.FileSystem;
		const context = yield* Effect.context<EngineServices>();
		const overlay = OverlayDocuments.make();
		const fileSystem = makeOverlayFileSystem(underlying, overlay);
		/** Held by an event for the whole of its step: one validation at a time. */
		const queue = yield* Semaphore.make(1);
		/**
		 * Held by an event while it applies its changes, on either path, and never while a step runs. A step event takes
		 * it after `queue`, never before, so the two cannot wait on each other.
		 */
		const applying = yield* Semaphore.make(1);

		const facts = makeFactGraph();
		yield* Effect.addFinalizer(() => Effect.sync(() => facts.dispose()));

		/** Every source, by name: a family's `build(key)` finds the source of its key here. */
		const sources = new Map<string, Source<unknown>>();
		const sourceNamed = <A>(name: string, initial: A, equals: (previous: A, next: A) => boolean): Source<A> => {
			const source = facts.source(name, initial, { equals });
			sources.set(name, source as Source<unknown>);
			return source;
		};
		const lookup = <A>(name: string): Source<A> => {
			const source = sources.get(name);
			if (source === undefined) throw new Error(`no source named "${name}"`);
			return source as Source<A>;
		};

		/** Open document, by absolute path, to a counter that moves on every open or change. */
		const documents = sourceNamed<ReadonlyMap<string, number>>("documents", new Map(), identical);
		const bundles = new Map<string, BundleSources>();
		const sourcesOf = (root: string): BundleSources => {
			const held = bundles.get(root);
			if (held !== undefined) return held;
			const created: BundleSources = {
				inputs: sourceNamed<Option.Option<BundleInputs>>(`inputs:${root}`, Option.none(), sameOption),
				result: sourceNamed<Option.Option<StepResult>>(`result:${root}`, Option.none(), sameOption),
			};
			bundles.set(root, created);
			return created;
		};

		const rendered = facts.family<ReadonlyArray<RenderedDiagnostic>>("rendered", (key) => {
			const result = lookup<Option.Option<StepResult>>(`result:${key}`);
			return (read) => Option.match(read(result), { onNone: () => [], onSome: renderDiagnostics });
		});
		const byFile = facts.family<DiagnosticsByFile>("byFile", (key) => {
			const list = rendered.get(key);
			return (read) => groupByFile(read(list));
		});

		/** What each bundle last reported, so the next validation says only what moved. */
		const published = new Map<string, DiagnosticsByFile>();
		const linkGraphs = new WeakMap<LoadedBundle, LinkGraph>();
		let documentCounter = 0;
		let sequence = 0;

		const pinnedRoots = (): ReadonlyArray<string> =>
			[...bundles].filter(([, held]) => Option.isSome(facts.current(held.inputs))).map(([root]) => root);
		const resultOf = (root: string): Option.Option<StepResult> => {
			const held = bundles.get(path.resolve(root));
			return held === undefined ? Option.none() : facts.current(held.result);
		};
		const owns = (root: string, file: string): boolean => {
			const relative = path.relative(root, file);
			return (
				relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
			);
		};

		/**
		 * Puts the event's changes into the overlay and commits every source change in one batch. Not interruptible, so a
		 * commit and the overlay it mirrors never part.
		 */
		const apply = (event: EngineEvent): Effect.Effect<Applied> =>
			Effect.uninterruptible(
				Effect.gen(function* () {
					const changes: Array<Change> = [];
					const touched: Array<string> = [];
					const openDocuments = new Map(facts.current(documents));
					let documentsMoved = false;
					const unpinned: Array<string> = [];
					for (const change of event.changes) {
						switch (change._tag) {
							case "DocumentOpened":
							case "DocumentChanged": {
								const file = path.resolve(change.path);
								yield* change._tag === "DocumentOpened"
									? overlay.open(file, change.text, change.version)
									: overlay.change(file, change.text, change.version);
								openDocuments.set(file, ++documentCounter);
								documentsMoved = true;
								touched.push(file);
								break;
							}
							case "DocumentClosed": {
								const file = path.resolve(change.path);
								yield* overlay.close(file);
								openDocuments.delete(file);
								documentsMoved = true;
								touched.push(file);
								break;
							}
							case "BundlePinned": {
								const root = path.resolve(change.inputs.root);
								const projectRoot = path.resolve(change.inputs.projectRoot);
								const inputs =
									root === change.inputs.root && projectRoot === change.inputs.projectRoot
										? change.inputs
										: { ...change.inputs, root, projectRoot };
								changes.push(set(sourcesOf(root).inputs, Option.some(inputs)));
								break;
							}
							case "BundleUnpinned": {
								const root = path.resolve(change.root);
								const held = bundles.get(root);
								if (held !== undefined) {
									changes.push(set(held.inputs, Option.none()), set(held.result, Option.none()));
									unpinned.push(root);
								}
								break;
							}
							// Accepted, and nothing to do yet.
							case "ConfigChanged":
							case "ConfigRemoved":
							case "FolderAdded":
							case "FolderRemoved":
								break;
						}
					}
					if (documentsMoved) changes.push(set(documents, openDocuments));
					const committed = changes.length === 0 ? { changed: [], recomputed: [] } : facts.commit(changes);
					// A bundle pinned again in the same event is still pinned: only the ones left unpinned lose their facts.
					for (const root of unpinned) {
						const held = bundles.get(root);
						if (held === undefined || Option.isSome(facts.current(held.inputs))) continue;
						byFile.remove(root);
						rendered.remove(root);
						published.delete(root);
					}
					return { recomputed: committed.recomputed, touched };
				}),
			);

		/** The pinned bundles an event validates, in order. */
		const selectRoots = (event: EngineEvent, touched: ReadonlyArray<string>): ReadonlyArray<string> => {
			const choice = event.validate ?? "touched";
			const pinned = pinnedRoots();
			if (choice === "none") return [];
			if (choice === "touched") {
				return [...new Set(touched.flatMap((file) => pinned.filter((root) => owns(root, file))))];
			}
			return [...new Set(choice.map((root) => path.resolve(root)))].filter((root) => pinned.includes(root));
		};

		/** Validates one pinned bundle and, when the step succeeds, commits its result. */
		const validate = (
			root: string,
			event: EngineEvent,
			references: ReadonlyMap<string, ReferenceContext> | undefined,
			recomputed: Array<Recomputed>,
		): Effect.Effect<BundleOutcome> =>
			Effect.gen(function* () {
				const held = bundles.get(root);
				const inputs = held === undefined ? Option.none() : facts.current(held.inputs);
				if (held === undefined || Option.isNone(inputs)) {
					return yield* Effect.die(new Error(`bundle "${root}" is not pinned`));
				}
				const step = yield* Effect.result(
					bundleStep({
						inputs: inputs.value,
						now: event.now,
						tier: event.tier,
						untracked: options.untracked,
						references: references?.get(root),
						target: event.target,
					}).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem), Effect.provideContext(context)),
				);
				// A failed step leaves the last result as it was.
				if (Result.isFailure(step)) return { _tag: "Failed", error: step.failure } as const;
				recomputed.push(...facts.commit([set(held.result, Option.some(step.success))]).recomputed);
				const fact = byFile.get(root);
				const read = facts.get(fact);
				recomputed.push(...facts.takeLog());
				// A compute that threw is a bug in the engine, not a result.
				if (Result.isFailure(read)) return yield* Effect.die(read.failure);
				const current = read.success;
				const changed = diffDiagnostics(published.get(root) ?? new Map(), current);
				published.set(root, current);
				return { _tag: "Validated", changed, current, bundle: step.success.run.bundle } as const;
			});

		const dispatchNow = Effect.fn("Engine.dispatch")(function* (event: EngineEvent): Effect.fn.Return<EventOutcome> {
			// Set first, so a defect in a step still leaves the span with what the event asked for.
			yield* Effect.annotateCurrentSpan({ tier: event.tier, changes: event.changes.length });
			// A validate root is resolved, so the references are looked up by the same resolved root whatever the caller wrote.
			const references =
				event.references === undefined
					? undefined
					: new Map([...event.references].map(([root, context]) => [path.resolve(root), context] as const));
			// Applying changes reads shared state, yields, and commits, so no two events apply at once. The number is taken
			// in the same turn, so the order of the numbers is the order the changes landed.
			const { applied, mine } = yield* applying.withPermit(
				Effect.gen(function* () {
					const number = ++sequence;
					return { applied: yield* apply(event), mine: number };
				}),
			);
			const recomputed: Array<Recomputed> = [...applied.recomputed];
			const outcomes = new Map<string, BundleOutcome>();
			for (const root of selectRoots(event, applied.touched)) {
				outcomes.set(root, yield* validate(root, event, references, recomputed));
			}
			const outcome: EventOutcome = {
				sequence: mine,
				bundles: outcomes,
				accepted: [],
				rejected: [],
				decoded: [],
				recomputed,
			};
			yield* Effect.annotateCurrentSpan({
				bundles: outcomes.size,
				recomputed: recomputed.length,
				rejected: outcome.rejected.length,
			});
			return outcome;
		});

		const linkGraphOf = (bundle: LoadedBundle): LinkGraph => {
			const held = linkGraphs.get(bundle);
			if (held !== undefined) return held;
			const created = Graph.fromBundle(bundle);
			linkGraphs.set(bundle, created);
			return created;
		};

		return {
			dispatch: (event) => (isBufferEdit(event) ? dispatchNow(event) : queue.withPermit(dispatchNow(event))),
			bundle: (root) => Effect.sync(() => Option.map(resultOf(root), (step) => step.run.bundle)),
			graph: (root) => Effect.sync(() => Option.map(resultOf(root), (step) => linkGraphOf(step.run.bundle))),
			signals: (root) => Effect.sync(() => Option.map(resultOf(root), (step) => step.run.signals)),
			bundleDiagnostics: (root) =>
				Effect.suspend((): Effect.Effect<DiagnosticsByFile> => {
					const key = path.resolve(root);
					if (Option.isNone(resultOf(key))) return Effect.succeed(new Map());
					const read = facts.get(byFile.get(key));
					// A compute that threw is a bug in the engine, not a result.
					return Result.isSuccess(read) ? Effect.succeed(read.success) : Effect.die(read.failure);
				}),
			result: (root) => Effect.sync(() => Option.map(resultOf(root), (step) => step.run)),
			configRevision: (root) =>
				Effect.sync(() => {
					const held = bundles.get(path.resolve(root));
					return held === undefined ? 0 : facts.revision(held.inputs);
				}),
			planMigration: (root, plan) =>
				queue.withPermit(
					Effect.gen(function* () {
						const held = bundles.get(path.resolve(root));
						const inputs = held === undefined ? Option.none() : facts.current(held.inputs);
						if (Option.isNone(inputs)) return Option.none<MigrationFixPlan>();
						const { migrationTarget: target, config } = inputs.value;
						if (target === undefined) return Option.none<MigrationFixPlan>();
						// Loaded here, not taken from the last step: the sources the plan reads come from the live overlay.
						const bundle = yield* Bundle.load({ root: inputs.value.root }).pipe(
							Effect.provideService(FileSystem.FileSystem, fileSystem),
							Effect.provideContext(context),
						);
						if (!readsOlderThan(bundle, target)) return Option.none<MigrationFixPlan>();
						return Option.some(
							yield* planMigrationFixes({
								bundle,
								config,
								target,
								now: plan.now,
								...(plan.files === undefined ? {} : { files: plan.files }),
								...(plan.only === undefined ? {} : { only: plan.only }),
							}).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem), Effect.provideContext(context)),
						);
					}),
				),
			snapshot: () => Effect.sync(() => facts.snapshot()),
		};
	});
