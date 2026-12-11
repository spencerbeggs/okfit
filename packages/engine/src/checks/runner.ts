import type { AnyCheck, DiagnosticSeverity, FactKey } from "@okfit/core";
import { Diagnostic, Facts, LintCode, OkfitConfig } from "@okfit/core";
import { RepositoryConfigRefusedError } from "@okfit/profiles";
import type { Context, DateTime } from "effect";
import { Cause, Effect, Option, Result, Schema } from "effect";
import type { Documents } from "../engine/documents.js";
import type { EngineServices } from "../engine/Engine.js";
import type { BundleInputs } from "../engine/events.js";
import { identical } from "../engine/same.js";
import type { Change, Fact, FactGraph, Source } from "../facts/FactGraph.js";
import { set } from "../facts/FactGraph.js";
import type { RevalidateTier } from "../session/tier.js";
import { rankOf } from "./registry.js";

/**
 * One run the engine owes: a check for a scope key. `file` is the bundle-relative path of the document of a
 * document-scope check and `undefined` for any other scope.
 *
 * @internal
 */
export interface DueRun {
	readonly check: AnyCheck;
	readonly root: string;
	readonly file: string | undefined;
}

/**
 * What the runner needs: the graph, the documents whose facts a check reads, the checks, the services a check's `run`
 * is served from (the overlay file system among them), and where a bundle's inputs live (the severity facts read them).
 *
 * @internal
 */
export interface RunnerEnv {
	readonly facts: FactGraph;
	readonly documents: Documents;
	readonly checks: ReadonlyArray<AnyCheck>;
	readonly context: Context.Context<EngineServices>;
	readonly inputsOf: (root: string) => Source<Option.Option<BundleInputs>>;
}

/**
 * The runner: which checks owe a run after a commit, the runs, and the diagnostics they stored.
 *
 * @internal
 */
export interface Runner {
	/**
	 * The runs owed for a root: every implemented check with a code that is not `off`, for each scope key (each document of
	 * `files` that holds a parse, for a document-scope check; the root, for a bundle-scope one), whose stored revisions
	 * (the facts it reads and the severity of its codes) moved, or that has no result. An opaque check runs on every `full`
	 * event and is not owed on the `edit` tier, where it keeps its last result.
	 */
	readonly due: (root: string, tier: RevalidateTier, files: ReadonlyArray<string>) => ReadonlyArray<DueRun>;
	/**
	 * Runs each of `runs` and answers the changes that store their results, in order: the diagnostics re-severitied by
	 * code (an `off` one dropped), the revisions the run read, and `now`. A run that fails stores one diagnostic naming
	 * the check; the other runs go on. A run that is refused for the git config of the repository it reads
	 * (`RepositoryConfigRefusedError`) is no diagnostic: it is a trust refusal, and fails the whole call as it failed the
	 * step before checks existed. The changes are not committed here.
	 */
	readonly run: (
		runs: ReadonlyArray<DueRun>,
		now: DateTime.Utc,
	) => Effect.Effect<ReadonlyArray<Change>, RepositoryConfigRefusedError>;
	/**
	 * Every result stored for the root, as diagnostics in {@link PRODUCER_ORDER} by code and then by scope key.
	 */
	readonly diagnosticsOf: (root: string) => ReadonlyArray<Diagnostic>;
	/**
	 * Drops the stored results of the root that no run could replace: a document that is not in `files` or holds no
	 * parse, and a check whose codes are all `off`.
	 */
	readonly prune: (root: string, files: ReadonlyArray<string>) => void;
	/** Drops everything stored or derived for the root. */
	readonly release: (root: string) => void;
}

/** What one run leaves: the diagnostics it gave, and the revisions of everything it read. */
interface StoredResult {
	readonly diagnostics: ReadonlyArray<Diagnostic>;
	readonly revisions: ReadonlyMap<string, number>;
	readonly ranAt: DateTime.Utc;
}

/** How many runs go at once. Memoized checks are cheap and synchronous in practice; an opaque one waits on I/O. */
const CONCURRENCY = 16;

const isLintCode = Schema.is(LintCode);

const resultKey = (id: string, root: string, file: string | undefined): string => `${id}\0${root}\0${file ?? ""}`;

const partsOfKey = (key: string): { readonly id: string; readonly root: string; readonly file: string } => {
	const [id = "", root = "", file = ""] = key.split("\0");
	return { id, root, file };
};

const severityKey = (root: string, code: string): string => `${root}\0${code}`;

const sameRevisions = (a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): boolean => {
	if (a.size !== b.size) return false;
	for (const [name, revision] of a) if (b.get(name) !== revision) return false;
	return true;
};

/** What a throw or a typed failure of a check says, as one line of text. */
const describeCause = (cause: Cause.Cause<unknown>): string => {
	const found = Cause.squash(cause);
	return found instanceof Error ? found.message : String(found);
};

/**
 * Builds the runner over one fact graph. A check's `reads` keys resolve by identity to the documents' facts
 * (`Facts.Document` to the document's parse, `Facts.LinkTargets` to the bundle's link targets, `Facts.Bundle` to the
 * assembled bundle); a key it cannot resolve, a set-scope check that is implemented, or two checks with one id is a
 * defect here, not a check that silently never runs.
 *
 * @internal
 */
export const makeRunner = (env: RunnerEnv): Runner => {
	const { facts, documents } = env;

	const resolvers = new Map<FactKey<unknown>, (root: string, file: string | undefined) => Fact<unknown>>([
		[
			Facts.Document,
			(root, file) => {
				if (file === undefined) throw new Error("Facts.Document is read for a document-scope run");
				return documents.parsed(root, file);
			},
		],
		[Facts.LinkTargets, (root) => documents.linkTargets(root)],
		[Facts.Bundle, (root) => documents.bundle(root)],
	]);

	const ids = new Set<string>();
	for (const check of env.checks) {
		if (ids.has(check.id)) throw new Error(`Two checks are registered under the id "${check.id}"`);
		ids.add(check.id);
		if (check.status !== "implemented") continue;
		if (check.scope === "set")
			throw new Error(`Check "${check.id}" has scope "set", which the engine does not run yet`);
		for (const [name, key] of Object.entries(check.reads)) {
			if (!resolvers.has(key))
				throw new Error(`Check "${check.id}" reads "${name}" (${key.name}), which the engine cannot supply`);
		}
	}
	/** Only an implemented check ever runs or stores anything: a planned or unavailable one has no scope key. */
	const active = env.checks.filter((check) => check.status === "implemented");

	const results = facts.sourceFamily<StoredResult | undefined>("result", () => undefined, { equals: identical });
	const severities = facts.family<DiagnosticSeverity | "off">("severity", (key) => {
		const root = key.slice(0, key.indexOf("\0"));
		const code = key.slice(key.indexOf("\0") + 1);
		const inputs = env.inputsOf(root);
		// A code is validated where the family is read: only a lint code has a severity.
		return (read) =>
			Option.match(read(inputs), {
				onNone: () => "off",
				onSome: ({ config }) => OkfitConfig.severityFor(config, code as LintCode),
			});
	});

	const valueIn = <A>(fact: Fact<A>): A => {
		const read = facts.get(fact);
		// A compute that threw is a bug in the engine, not a result.
		if (Result.isFailure(read)) throw read.failure;
		return read.success;
	};

	const lintCodesOf = (check: AnyCheck): ReadonlyArray<string> => check.codes.filter((code) => isLintCode(code));

	const severityOf = (root: string, code: string): DiagnosticSeverity | "off" | undefined =>
		isLintCode(code) ? valueIn(severities.get(severityKey(root, code))) : undefined;

	/** A check is off for a root when every code it may emit is configured `off`; a code with no lint entry is never off. */
	const disabled = (root: string, check: AnyCheck): boolean =>
		check.codes.every((code) => severityOf(root, code) === "off");

	/** The scope keys a check runs for: its documents (those that hold a parse), or the root. */
	const scopeFiles = (
		check: AnyCheck,
		root: string,
		files: ReadonlyArray<string>,
	): ReadonlyArray<string | undefined> =>
		check.scope === "document"
			? files.filter((file) => file.endsWith(".md") && valueIn(documents.parsed(root, file)) !== undefined)
			: [undefined];

	/** The values a check reads and the revisions of those facts and of the severity of its codes. */
	const inputsOfRun = (check: AnyCheck, root: string, file: string | undefined) => {
		const values: Record<string, unknown> = {};
		const revisions = new Map<string, number>();
		for (const [name, key] of Object.entries(check.reads)) {
			const fact = (resolvers.get(key) as (root: string, file: string | undefined) => Fact<unknown>)(root, file);
			values[name] = valueIn(fact);
			revisions.set(`read:${name}`, facts.revision(fact));
		}
		for (const code of lintCodesOf(check)) {
			const fact = severities.get(severityKey(root, code));
			valueIn(fact);
			revisions.set(`severity:${code}`, facts.revision(fact));
		}
		return { values, revisions };
	};

	const due: Runner["due"] = (root, tier, files) => {
		const owed: Array<DueRun> = [];
		for (const check of active) {
			if (check.kind === "opaque" && tier === "edit") continue;
			if (disabled(root, check)) continue;
			for (const file of scopeFiles(check, root, files)) {
				const stored = facts.current(results.get(resultKey(check.id, root, file)));
				// Refresh policies are applied here once an opaque check may declare one: until then it runs every `full` event.
				if (
					stored === undefined ||
					check.kind === "opaque" ||
					!sameRevisions(stored.revisions, inputsOfRun(check, root, file).revisions)
				) {
					owed.push({ check, root, file });
				}
			}
		}
		return owed;
	};

	/** The diagnostics a run gave, each at the severity its code is configured to, an `off` one dropped. */
	const atConfiguredSeverity = (root: string, given: ReadonlyArray<Diagnostic>): ReadonlyArray<Diagnostic> =>
		given.flatMap((entry) => {
			const resolved = severityOf(root, entry.code);
			if (resolved === undefined) return [entry];
			if (resolved === "off") return [];
			return [resolved === entry.severity ? entry : Diagnostic.make({ ...entry, severity: resolved })];
		});

	const execute = (owed: DueRun, now: DateTime.Utc): Effect.Effect<Change, RepositoryConfigRefusedError> =>
		Effect.gen(function* () {
			const { check, root, file } = owed;
			const { values, revisions } = inputsOfRun(check, root, file);
			// A check's requirements are `any` in a registry; the engine's context serves what a check may require.
			const running = check.run({ root, file, values, now }).pipe(Effect.provideContext(env.context)) as Effect.Effect<
				ReadonlyArray<Diagnostic>,
				unknown
			>;
			const exit = yield* Effect.exit(running);
			let diagnostics: ReadonlyArray<Diagnostic>;
			if (exit._tag === "Success") {
				diagnostics = atConfiguredSeverity(root, exit.value);
			} else if (Cause.hasInterruptsOnly(exit.cause)) {
				return yield* Effect.interrupt;
			} else {
				// A refusal of the repository's git config guards what runs there: it is never a finding about the check.
				const refusal = Cause.findErrorOption(exit.cause);
				if (Option.isSome(refusal) && refusal.value instanceof RepositoryConfigRefusedError) {
					return yield* Effect.fail(refusal.value);
				}
				diagnostics = [
					Diagnostic.make({
						file: file ?? "",
						code: check.codes[0] as Diagnostic["code"],
						severity: "error",
						message: `check "${check.id}" failed: ${describeCause(exit.cause)}`,
					}),
				];
			}
			return set(results.get(resultKey(check.id, root, file)), { diagnostics, revisions, ranAt: now });
		});

	return {
		due,
		run: (runs, now) => Effect.forEach(runs, (owed) => execute(owed, now), { concurrency: CONCURRENCY }),
		diagnosticsOf: (root) => {
			const order = new Map(env.checks.map((check, at) => [check.id, at] as const));
			const entries: Array<{ readonly diagnostic: Diagnostic; readonly file: string; readonly check: number }> = [];
			for (const key of results.keys()) {
				const parts = partsOfKey(key);
				if (parts.root !== root) continue;
				const stored = facts.current(results.get(key));
				if (stored === undefined) continue;
				const { file } = parts;
				const check = order.get(parts.id) ?? 0;
				for (const diagnostic of stored.diagnostics) entries.push({ diagnostic, file, check });
			}
			return entries
				.toSorted(
					(a, b) =>
						rankOf(a.diagnostic.code) - rankOf(b.diagnostic.code) ||
						(a.file === b.file ? 0 : a.file < b.file ? -1 : 1) ||
						a.check - b.check,
				)
				.map((entry) => entry.diagnostic);
		},
		prune: (root, files) => {
			const live = new Set<string>();
			for (const check of active) {
				if (disabled(root, check)) continue;
				for (const file of scopeFiles(check, root, files)) live.add(resultKey(check.id, root, file));
			}
			for (const key of results.keys()) if (partsOfKey(key).root === root && !live.has(key)) results.remove(key);
		},
		release: (root) => {
			for (const key of results.keys()) if (partsOfKey(key).root === root) results.remove(key);
			for (const check of env.checks) for (const code of lintCodesOf(check)) severities.remove(severityKey(root, code));
		},
	};
};
