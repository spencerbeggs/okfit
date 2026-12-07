import type { BundleLoadError, Diagnostic, LoadedBundle } from "@okfit/core";
import { RepositoryConfigRefusedError } from "@okfit/profiles";
import type { Context, Path } from "effect";
import { Effect, FileSystem, Option, Result } from "effect";
import { localTrackedFindings } from "../config/localTracked.js";
import type { BundleEntry, BundleSet } from "../config/set.js";
import type { Change, FactGraph, Source } from "../facts/FactGraph.js";
import { set } from "../facts/FactGraph.js";
import type { RevalidateError } from "../session/tier.js";
import type { ReferenceContext } from "../validate/references.js";
import { loadSet, referenceContextFor } from "../validate/references.js";
import { refusedCheckoutFinding } from "../validate/refusedCheckout.js";
import type { BundleRun, SetRunResult } from "../validate/runSet.js";
import type { StepResult } from "./bundleStep.js";
import { bundleStep } from "./bundleStep.js";
import type { BundleSources, EngineOptions, EngineServices } from "./Engine.js";
import type { BundleInputs, EngineEvent, FolderState } from "./events.js";
import type { FolderOwner } from "./folders.js";
import { identical, sameOption } from "./same.js";

/**
 * What one bundle's step came to, before it is published: the step's result, the finding that a refused checkout
 * stands for, or the failure that left the last result as it was.
 *
 * @internal
 */
export type StepOutcome =
	| { readonly _tag: "Stepped"; readonly step: StepResult }
	| { readonly _tag: "Refused"; readonly finding: Diagnostic }
	| { readonly _tag: "Failed"; readonly error: RevalidateError };

/**
 * What the set step of an event worked out for one folder bundle that event validates.
 *
 * @internal
 */
export interface RootPrep {
	readonly owner: FolderOwner;
	/** What the bundle's references resolve against; absent when it has none to resolve. */
	readonly references: ReferenceContext | undefined;
	/** The bundle as the set load read it, so the step does not load it again. */
	readonly bundle: LoadedBundle | undefined;
	/** Why the set could not be loaded: it fails every bundle that was to be validated. */
	readonly failure: BundleLoadError | undefined;
}

/**
 * What the engine needs of the folders and the pins to run the set step and the folder bundles' steps.
 *
 * @internal
 */
export interface SetStepEnv {
	readonly facts: FactGraph;
	readonly path: Path.Path;
	/** The overlay file system: a step reads the open buffers, never the bare disk. */
	readonly fileSystem: FileSystem.FileSystem;
	readonly context: Context.Context<EngineServices>;
	readonly options: EngineOptions;
	readonly isPinned: (root: string) => boolean;
	readonly owners: () => ReadonlyMap<string, FolderOwner>;
	readonly stateOf: (folder: string) => Option.Option<FolderState>;
	readonly resultOf: (root: string) => Option.Option<StepResult>;
}

/**
 * The set step and the step of a folder bundle, with the state only they write.
 *
 * @remarks
 * Everything here that is written outside a graph commit is written under the step queue alone (`prepare` and `run`
 * hold no other lock, and `forget` is called from an event's apply turn, which a step event takes after the queue) and
 * is read by no query: the roots a step has been attempted for, and each root's last reference context. Everything a
 * query reads is a source, replaced in one synchronous graph commit: `setFindings:<folder>` and `refusal:<root>`.
 *
 * @internal
 */
export interface SetSteps {
	/**
	 * The set step: once per folder that an event resolved or that holds a bundle the event validates, publishes the
	 * folder's own findings and, on the `full` tier when a bundle to validate declares a reference, loads the set once and
	 * builds each such bundle's reference context. On the `edit` tier the last context is reused and nothing is loaded,
	 * resolved or asked of git.
	 */
	readonly prepare: (request: {
		readonly event: EngineEvent;
		/** The roots the event validates. */
		readonly roots: ReadonlyArray<string>;
		/** The folders the event resolved to a new state. */
		readonly resolved: ReadonlyMap<string, FolderState>;
	}) => Effect.Effect<ReadonlyMap<string, RootPrep>>;
	/** Runs one bundle's step: the pinned one as it is, or a folder bundle's. Never fails: a failure is the outcome. */
	readonly run: (request: {
		readonly root: string;
		readonly inputs: BundleInputs;
		readonly event: EngineEvent;
		/** The reference context of a pinned bundle. */
		readonly references: ReferenceContext | undefined;
		readonly prepared: ReadonlyMap<string, RootPrep>;
	}) => Effect.Effect<StepOutcome>;
	/** The changes that publish an outcome: one batch, with no yield between them. */
	readonly publish: (root: string, held: BundleSources, outcome: StepOutcome) => ReadonlyArray<Change>;
	/** The changes that clear what a folder commit retired: the roots that left every set and the folders that are gone. */
	readonly clearing: (request: {
		readonly retired: ReadonlyArray<string>;
		readonly resolved: ReadonlyMap<string, FolderState>;
		readonly removed: ReadonlyArray<string>;
	}) => ReadonlyArray<Change>;
	/** Drops what a step remembers of a root that has no result and no inputs any more. */
	readonly forget: (root: string) => void;
	/** Whether a step has been attempted for the root, succeeded or not, since it last had no inputs. */
	readonly attempted: (root: string) => boolean;
	/** The folder's last run in `runSet`'s shape; see `EngineShape.setRun`. */
	readonly setRun: (folder: string, entries: ReadonlyArray<BundleEntry>) => Option.Option<SetRunResult>;
}

/** The findings of a folder that has none. */
const NO_FINDINGS: ReadonlyArray<Diagnostic> = [];

/**
 * Builds the set step over one fact graph.
 *
 * @internal
 */
export const makeSetSteps = (env: SetStepEnv): SetSteps => {
	const { facts } = env;
	const findings = new Map<string, Source<ReadonlyArray<Diagnostic>>>();
	const refusals = new Map<string, Source<Option.Option<Diagnostic>>>();
	const findingsSource = (folder: string): Source<ReadonlyArray<Diagnostic>> => {
		const held = findings.get(folder);
		if (held !== undefined) return held;
		const created = facts.source<ReadonlyArray<Diagnostic>>(`setFindings:${folder}`, NO_FINDINGS, {
			equals: identical,
		});
		findings.set(folder, created);
		return created;
	};
	const refusalSource = (root: string): Source<Option.Option<Diagnostic>> => {
		const held = refusals.get(root);
		if (held !== undefined) return held;
		const created = facts.source<Option.Option<Diagnostic>>(`refusal:${root}`, Option.none(), { equals: sameOption });
		refusals.set(root, created);
		return created;
	};

	/** Written under the step queue only, read by no query. */
	const attempts = new Set<string>();
	const lastContexts = new Map<string, ReferenceContext>();

	/** Publishes the folder's own findings: `set.issues`, and on the `full` tier with the git lint on, the tracked-local check. */
	const publishFindings = (folder: string, bundleSet: BundleSet, event: EngineEvent) =>
		Effect.gen(function* () {
			const tracked =
				event.tier === "full" && env.options.untracked
					? yield* localTrackedFindings(bundleSet).pipe(Effect.provideContext(env.context))
					: [];
			facts.commit([set(findingsSource(folder), [...bundleSet.issues, ...tracked])]);
		});

	const rootPrep = (owner: FolderOwner, parts: Partial<Omit<RootPrep, "owner">>): RootPrep => ({
		owner,
		references: parts.references,
		bundle: parts.bundle,
		failure: parts.failure,
	});

	const prepare: SetSteps["prepare"] = ({ event, roots, resolved }) =>
		Effect.gen(function* () {
			const prepared = new Map<string, RootPrep>();
			const owners = env.owners();
			const byFolder = new Map<string, Array<FolderOwner & { readonly root: string }>>();
			for (const root of roots) {
				const owner = owners.get(root);
				if (owner === undefined) continue;
				const members = byFolder.get(owner.folder) ?? [];
				byFolder.set(owner.folder, members);
				// A pinned bundle owns its inputs and its step: it makes its folder's set step run, and nothing more.
				if (!env.isPinned(root)) members.push({ ...owner, root });
			}
			for (const [folder, state] of resolved) {
				if (state._tag === "Resolved" && !byFolder.has(folder)) byFolder.set(folder, []);
			}
			for (const [folder, members] of byFolder) {
				const state = env.stateOf(folder);
				if (Option.isNone(state) || state.value._tag !== "Resolved") continue;
				const bundleSet = state.value.set;
				yield* publishFindings(folder, bundleSet, event);
				// The edit tier loads and resolves nothing: it reuses the last context under the entry's current declarations. The
				// full tier builds contexts only for a set in which a bundle to validate declares a reference.
				const references = members.some((member) => member.entry.references.size > 0);
				if (event.tier === "edit" || !references) {
					for (const member of members) {
						if (event.tier === "full") lastContexts.delete(member.root);
						const last = lastContexts.get(member.root);
						const reused =
							last === undefined
								? undefined
								: { ...last, references: member.entry.references, declaredIn: member.entry.declaredIn };
						prepared.set(member.root, rootPrep(member, { references: reused }));
					}
					continue;
				}
				// A bundle that fails to load fails the whole load, as `runSet` does: each bundle to validate fails with it.
				const loaded = yield* Effect.result(
					loadSet(bundleSet).pipe(
						Effect.provideService(FileSystem.FileSystem, env.fileSystem),
						Effect.provideContext(env.context),
					),
				);
				for (const member of members) {
					if (Result.isFailure(loaded)) {
						prepared.set(member.root, rootPrep(member, { failure: loaded.failure }));
						continue;
					}
					const context = referenceContextFor(member.entry, loaded.success);
					lastContexts.set(member.root, context);
					prepared.set(
						member.root,
						rootPrep(member, { references: context, bundle: loaded.success.loaded.get(member.entry.root)?.bundle }),
					);
				}
			}
			return prepared;
		});

	const run: SetSteps["run"] = ({ root, inputs, event, references, prepared }) =>
		Effect.gen(function* () {
			attempts.add(root);
			// A pinned root is never prepared (see `prepare`): it runs on the pin's own references and loads its own bundle.
			const prep = prepared.get(root);
			if (prep?.failure !== undefined) return { _tag: "Failed", error: prep.failure } as const;
			const step = yield* Effect.result(
				bundleStep({
					inputs,
					now: event.now,
					tier: event.tier,
					untracked: env.options.untracked,
					references: prep === undefined ? references : prep.references,
					bundle: prep?.bundle,
					target: event.target,
				}).pipe(Effect.provideService(FileSystem.FileSystem, env.fileSystem), Effect.provideContext(env.context)),
			);
			if (Result.isSuccess(step)) return { _tag: "Stepped", step: step.success } as const;
			// A checkout whose own git config names a refused key is that bundle's finding, never its failure: the other
			// bundles still report. A refusal in the consumer's own repository fails the bundle.
			if (
				prep !== undefined &&
				step.failure instanceof RepositoryConfigRefusedError &&
				Option.isSome(prep.owner.entry.checkout)
			) {
				return {
					_tag: "Refused",
					finding: refusedCheckoutFinding({ bundle: prep.owner.entry.name, refused: step.failure }),
				} as const;
			}
			return { _tag: "Failed", error: step.failure } as const;
		});

	const publish: SetSteps["publish"] = (root, held, outcome) => {
		switch (outcome._tag) {
			case "Stepped": {
				const refusal = refusals.get(root);
				return [
					set(held.result, Option.some(outcome.step)),
					...(refusal === undefined ? [] : [set(refusal, Option.none<Diagnostic>())]),
				];
			}
			case "Refused":
				return [set(held.result, Option.none()), set(refusalSource(root), Option.some(outcome.finding))];
			case "Failed":
				return [];
		}
	};

	const clearing: SetSteps["clearing"] = ({ retired, resolved, removed }) => {
		const changes: Array<Change> = [];
		for (const root of retired) {
			const refusal = refusals.get(root);
			if (refusal !== undefined) changes.push(set(refusal, Option.none<Diagnostic>()));
		}
		for (const folder of removed) {
			const held = findings.get(folder);
			if (held !== undefined) changes.push(set(held, NO_FINDINGS));
		}
		for (const [folder, state] of resolved) {
			const held = findings.get(folder);
			if (state._tag === "Failed" && held !== undefined) changes.push(set(held, NO_FINDINGS));
		}
		return changes;
	};

	/** One entry as `runSet` reports it, from what the last steps published. */
	const bundleRun = (entry: BundleEntry): BundleRun => {
		if (entry.state !== "present") return { entry, result: Option.none() };
		const root = env.path.resolve(entry.root);
		const refusal = refusals.has(root) ? facts.current(refusalSource(root)) : Option.none<Diagnostic>();
		if (Option.isSome(refusal)) {
			return { entry: { ...entry, issues: [...entry.issues, refusal.value] }, result: Option.none() };
		}
		const step = env.resultOf(root);
		if (Option.isNone(step)) return { entry, result: Option.none() };
		const { run: ran } = step.value;
		return {
			entry,
			result: Option.some({ ...ran, report: { ...ran.report, lint: [...ran.report.lint, ...entry.issues] } }),
		};
	};

	return {
		prepare,
		run,
		publish,
		clearing,
		forget: (root) => {
			attempts.delete(root);
			lastContexts.delete(root);
		},
		attempted: (root) => attempts.has(root),
		setRun: (folder, entries) => {
			const key = env.path.resolve(folder);
			const state = env.stateOf(key);
			if (Option.isNone(state) || state.value._tag !== "Resolved") return Option.none();
			const held = findings.get(key);
			return Option.some({
				projectRoot: state.value.set.projectRoot,
				runs: entries.map(bundleRun),
				issues: held === undefined ? NO_FINDINGS : facts.current(held),
			});
		},
	};
};
