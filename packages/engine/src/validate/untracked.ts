import type { GitCommandError, UnknownRefError } from "@effected/git";
import { Git } from "@effected/git";
import type { LoadedBundle, LoadedConcept, OkfitConfig } from "@okfit/core";
import { Diagnostic, DiagnosticRange, OkfitConfig as OkfitConfigNS } from "@okfit/core";
import type { PlatformError } from "effect";
import { Effect, FileSystem, Option, Path } from "effect";
import type { ReferenceContext } from "./references.js";
import { resolveReference } from "./references.js";
import { locateResource } from "./repository.js";
import { isDescriptor, resourceValuesOf } from "./resources.js";

type State = "tracked" | "ignored" | "untracked";

/**
 * Classifies repo-relative paths (all existing on disk) against ONE repository:
 * a path inside a registered submodule is delegated to that submodule's own
 * index (recursing for nested submodules); the submodule path itself is
 * tracked (it is a gitlink); everything else costs one `Git.lsFiles` and at
 * most one `Git.checkIgnore` for the whole batch. A directory is tracked when
 * the index lists at least one file under it. A submodule that cannot be
 * queried counts as tracked, since the superproject tracks the submodule path
 * itself.
 */
const classify = (
	git: Git["Service"],
	repoRoot: string,
	rels: ReadonlyArray<string>,
	join: (...parts: Array<string>) => string,
): Effect.Effect<Map<string, State>, never> =>
	Effect.gen(function* () {
		const result = new Map<string, State>();
		const submodules = yield* git.submoduleStatus(repoRoot).pipe(Effect.orElseSucceed(() => []));
		const own: Array<string> = [];
		const nested = new Map<string, Array<string>>();
		for (const rel of rels) {
			const sub = submodules.find((entry) => rel === entry.path || rel.startsWith(`${entry.path}/`));
			if (sub === undefined) {
				own.push(rel);
			} else if (rel === sub.path) {
				result.set(rel, "tracked");
			} else {
				const bucket = nested.get(sub.path) ?? [];
				bucket.push(rel);
				nested.set(sub.path, bucket);
			}
		}
		for (const [subPath, bucket] of nested) {
			const inner = yield* classify(
				git,
				join(repoRoot, subPath),
				bucket.map((rel) => rel.slice(subPath.length + 1)),
				join,
			);
			for (const rel of bucket) result.set(rel, inner.get(rel.slice(subPath.length + 1)) ?? "tracked");
		}
		if (own.length === 0) return result;
		// A failed query means we cannot prove anything: report nothing rather than guess.
		const entries = yield* git.lsFiles(repoRoot, { pathspec: own }).pipe(Effect.option);
		if (entries._tag === "None") {
			for (const rel of own) result.set(rel, "tracked");
			return result;
		}
		const indexed = entries.value.map((entry) => entry.path);
		const notTracked = own.filter((rel) => !indexed.some((p) => p === rel || p.startsWith(`${rel}/`)));
		for (const rel of own) if (!notTracked.includes(rel)) result.set(rel, "tracked");
		if (notTracked.length === 0) return result;
		const ignored = yield* git.checkIgnore(repoRoot, notTracked).pipe(Effect.option);
		const ignoredSet = new Set(ignored._tag === "Some" ? ignored.value : []);
		for (const rel of notTracked) result.set(rel, ignoredSet.has(rel) ? "ignored" : "untracked");
		return result;
	});

/**
 * Issue #279: a `resource` or `sources[].resource` literal path that exists on
 * disk but would not exist in a clean checkout. `resource-ignored` flags a
 * gitignored file; `resource-untracked` flags a file git does not track yet
 * (never raised once the file is staged, since the index lists it). Scope is
 * the literal `resource` / `sources[].resource` values `lintResources` walks:
 * descriptors and globs are skipped, and a missing file stays
 * `source-resource-missing`'s. A bundle outside a git repository is skipped,
 * as is everything when both codes are `off` (no filesystem or git access).
 * The git queries are batched: one `lsFiles` and at most one `checkIgnore` per
 * repository, with submodules resolved against their own index.
 *
 * With a `references` context it also judges a named reference (`kit:src/a.ts`) that resolves to a file under a
 * present root, asking git from the file's own directory because the root is usually another repository. A reference
 * that is absent, missing or leads out of its root never reaches git.
 *
 * Every git query runs in `@effected/git`'s untrusted mode (the bundle, or a referenced file, can sit in a declared
 * checkout whose own `.git/config` is not trusted). The mode fails closed, and the lint stays silent for a repository
 * it cannot ask, so a config key the kit cannot neutralise (one holding `=`) skips the lint rather than failing it.
 *
 * @public
 */
export const lintUntrackedResources = (
	bundle: LoadedBundle,
	config: OkfitConfig,
	projectRoot: string,
	references?: ReferenceContext,
): Effect.Effect<
	ReadonlyArray<Diagnostic>,
	PlatformError.PlatformError | GitCommandError | UnknownRefError,
	FileSystem.FileSystem | Path.Path | Git
> =>
	Effect.gen(function* () {
		const ignoredSeverity = OkfitConfigNS.severityFor(config, "resource-ignored");
		const untrackedSeverity = OkfitConfigNS.severityFor(config, "resource-untracked");
		if (ignoredSeverity === "off" && untrackedSeverity === "off") return [];
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const git = yield* Git;

		// Existing literal targets first: no git spawn unless there is something to check.
		const targets: Array<{
			readonly concept: LoadedConcept;
			readonly value: string;
			readonly fieldPath: ReadonlyArray<string | number>;
			readonly real: string;
			/** The directory git is asked from: the bundle root, or a referenced file's own directory. */
			readonly anchor: string;
		}> = [];
		for (const [, concept] of bundle.concepts) {
			for (const { value, path: fieldPath } of resourceValuesOf(concept)) {
				if (isDescriptor(value)) {
					// A named reference to a file under a present root: judged where that file lives.
					if (references === undefined) continue;
					const resolution = yield* resolveReference(references, value);
					if (
						resolution._tag !== "file" ||
						Option.exists(resolution.root.local, (root) => root === resolution.absolute)
					)
						continue;
					const real = yield* fs.realPath(resolution.absolute).pipe(Effect.orElseSucceed(() => undefined));
					if (real !== undefined) targets.push({ concept, value, fieldPath, real, anchor: path.dirname(real) });
					continue;
				}
				// A value (or a symlink under it) leaving the project root is never stat'ed and never reaches git;
				// `lintResources` reports it, so this lint stays silent and one value gets one report.
				const location = yield* locateResource({ bundle, concept, value, projectRoot });
				if (location._tag === "found")
					targets.push({ concept, value, fieldPath, real: location.real, anchor: bundle.root });
			}
		}
		if (targets.length === 0) return [];

		// One repository per anchor directory: the bundle's own, and each referenced checkout's.
		const topOf = new Map<string, string | undefined>();
		for (const anchor of new Set(targets.map((target) => target.anchor))) {
			const top = yield* git
				.repoRoot(yield* fs.realPath(anchor))
				// Like every other query here, a repository that cannot be asked proves nothing, so the lint stays silent:
				// not a repository, or untrusted mode failing closed (`GitCommandError`, e.g. a config key holding `=`).
				.pipe(
					Effect.catchTag("NotARepositoryError", () => Effect.succeed(undefined)),
					Effect.catchTag("GitCommandError", () => Effect.succeed(undefined)),
				);
			topOf.set(anchor, top === undefined ? undefined : yield* fs.realPath(top));
		}

		const relOf = (topReal: string, real: string): string | undefined => {
			const rel = path.relative(topReal, real);
			return rel === "" || rel.startsWith("..") || path.isAbsolute(rel) ? undefined : rel.split(path.sep).join("/");
		};
		const statesOf = new Map<string, Map<string, State>>();
		for (const topReal of new Set([...topOf.values()].flatMap((top) => top ?? []))) {
			const rels = [
				...new Set(targets.flatMap((t) => (topOf.get(t.anchor) === topReal ? (relOf(topReal, t.real) ?? []) : []))),
			];
			if (rels.length > 0)
				statesOf.set(topReal, yield* classify(git, topReal, rels, (...parts) => path.join(...parts)));
		}

		const diagnostics: Array<Diagnostic> = [];
		for (const target of targets) {
			const topReal = topOf.get(target.anchor);
			if (topReal === undefined) continue;
			const rel = relOf(topReal, target.real);
			const state = rel === undefined ? "tracked" : (statesOf.get(topReal)?.get(rel) ?? "tracked");
			if (state === "tracked") continue;
			const severity = state === "ignored" ? ignoredSeverity : untrackedSeverity;
			if (severity === "off") continue;
			const range = DiagnosticRange.forFrontmatterPath(target.concept.document, target.fieldPath);
			diagnostics.push(
				Diagnostic.make({
					file: target.concept.path,
					code: state === "ignored" ? "resource-ignored" : "resource-untracked",
					severity,
					message:
						state === "ignored"
							? `Resource "${target.value}" exists locally but is gitignored, so other checkouts will not have it; restate the reasoning in the concept instead of citing it`
							: `Resource "${target.value}" exists locally but is not tracked by git yet; add it to the index or stop citing it`,
					...(range === undefined ? {} : { range }),
				}),
			);
		}
		return diagnostics;
	}).pipe(Git.withRunOptions({ untrusted: true }));
