import type { SparseCheckoutSetResult, SubmoduleState } from "@effected/git";
import { Git, GitCommandError, GitRef, GitRemote } from "@effected/git";
import { Context, Effect, FileSystem, Layer, Option, Path, Result, Schema } from "effect";

/**
 * One checkout, described as plain git plumbing: where it comes from, where it lives, how it is placed and which part
 * of it is checked out. It knows nothing of bundles or config, so it can be lifted into a shared package.
 *
 * @public
 */
export interface MountSpec {
	/** The submodule's name in `.gitmodules` (a clone ignores it). */
	readonly name: string;
	/** The remote. */
	readonly url: string;
	/** Absolute, already placed by the boundary resolver. */
	readonly path: string;
	readonly kind: "submodule" | "clone";
	/** The superproject root (absolute): where `.gitmodules` and `.git/info/exclude` live. */
	readonly superproject: string;
	/** Cone-mode directories; `None` is a full checkout. */
	readonly sparse: Option.Option<ReadonlyArray<string>>;
	/** `None` follows the remote's default branch. */
	readonly branch: Option.Option<string>;
}

/**
 * What is at a checkout's path.
 *
 * @remarks
 * `Missing` covers nothing at the path, an empty directory, and (for a submodule) one registered but not initialised.
 * `Directory` is anything else that is not the top of a work tree of its own (a file, a directory holding other
 * things). `following` is the remote branch the counts compare against (`""` when none can be named offline); `ahead`
 * and `behind` are against `origin/<following>` as last fetched.
 *
 * @public
 */
export type MountState =
	| { readonly _tag: "Missing" }
	| { readonly _tag: "Directory" }
	| {
			readonly _tag: "Repository";
			readonly head: string;
			/** `None`: detached. */
			readonly branch: Option.Option<string>;
			readonly following: string;
			readonly ahead: number;
			readonly behind: number;
			/** Anything staged, unstaged, conflicted or untracked. */
			readonly dirty: boolean;
			/** Submodule only: the superproject's recorded commit, and whether HEAD differs from it. */
			readonly pin: Option.Option<{ readonly commit: string; readonly moved: boolean }>;
			/** Submodule only: the `.gitmodules` URL when it names another repository than `spec.url`. */
			readonly urlMismatch: Option.Option<string>;
	  };

/**
 * What a `mount` or `update` did.
 *
 * @public
 */
export type MountAction =
	| "added"
	| "initialized"
	| "cloned"
	| "fast-forwarded"
	| "pinned"
	| "unchanged"
	| "skipped"
	| "unavailable";

/**
 * Why a checkout was left alone.
 *
 * @public
 */
export type SkipReason =
	| "dirty"
	| "ahead"
	| "diverged"
	| "other-branch"
	| "detached"
	| "url-mismatch"
	| "not-a-repository";

/**
 * The result of a `mount` or `update`: the action, why it was skipped, a one-line detail, and the state afterwards.
 *
 * @public
 */
export interface MountOutcome {
	readonly action: MountAction;
	readonly reason: Option.Option<SkipReason>;
	/** git's own words for `unavailable`, or the paths a sparse change left behind. One line. */
	readonly detail: Option.Option<string>;
	/** After the action. */
	readonly state: MountState;
}

/**
 * A git failure that is not an access refusal, or a spec the plumbing refused before running git.
 *
 * @public
 */
export class MountGitError extends Schema.TaggedError<MountGitError>()("MountGitError", {
	checkout: Schema.String,
	operation: Schema.String,
	message: Schema.String,
}) {}

type Services = FileSystem.FileSystem | Path.Path;

const untrusted = Git.withRunOptions({ untrusted: true });
/** `ext::` runs its URL as a command; the kit's untrusted mode closes it for reads only, so every network call closes it itself. */
const network = Git.withRunOptions({ config: { "protocol.ext.allow": "never", "protocol.fd.allow": "never" } });
/**
 * `fetch` and `merge` inside a checkout refresh its index, which runs the program its `core.fsmonitor` names. The
 * untrusted mode is for reads (it empties filters), so the writes that run in a checkout close only this vector.
 */
const inCheckout = Git.withRunOptions({ config: { "core.fsmonitor": "false" } });

const GLOB = /[*?[\]{}\\!]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]/;

const refusalDetail = (error: GitCommandError): string => {
	const lines = error.stderr
		.split("\n")
		.map((line) => line.trim())
		.filter(
			(line) =>
				line !== "" && !/^(fatal: Could not read from remote|Please make sure|and the repository exists)/.test(line),
		);
	return lines[0] ?? error.access ?? "the remote refused access";
};

/** Runs `self`; an access refusal becomes a failed `Result` carrying git's line, anything else stays a failure. */
const refusable = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<Result.Result<A, string>, E, R> =>
	self.pipe(
		Effect.map((a): Result.Result<A, string> => Result.succeed(a)),
		Effect.catch((e) =>
			e instanceof GitCommandError && e.access !== undefined
				? Effect.succeed<Result.Result<A, string>>(Result.fail(refusalDetail(e)))
				: Effect.fail(e),
		),
	);

const normaliseSparse = (entry: string): string => entry.replace(/^\/+|\/+$/g, "");

const sameSet = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean => {
	const left = [...new Set(a.map(normaliseSparse))].sort();
	const right = [...new Set(b.map(normaliseSparse))].sort();
	return left.length === right.length && left.every((entry, index) => entry === right[index]);
};

const sameRemote = (a: string, b: string): boolean => {
	const strip = (url: string) =>
		url
			.trim()
			.replace(/\/+$/, "")
			.replace(/\.git$/, "");
	if (strip(a) === strip(b)) return true;
	return Option.getOrElse(
		Option.zipWith(GitRemote.parse(a), GitRemote.parse(b), (x, y) => GitRemote.equals(x, y)),
		() => false,
	);
};

const escapePattern = (text: string): string => text.replace(/[\\*?[\]]/g, "\\$&");

const make = Effect.gen(function* () {
	const git = yield* Git;
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const services = yield* Effect.context<Services>();

	const fail = (spec: MountSpec, operation: string) => (cause: { readonly message: string }) =>
		new MountGitError({ checkout: spec.path, operation, message: cause.message });
	const refuse = (spec: MountSpec, message: string) =>
		Effect.fail(new MountGitError({ checkout: spec.path, operation: "validate", message }));

	const relativeInside = (spec: MountSpec): Option.Option<string> => {
		const relative = path.relative(spec.superproject, spec.path);
		return relative === "" || relative.startsWith("..") || path.isAbsolute(relative)
			? Option.none()
			: Option.some(relative);
	};

	/** Every argument is data from config: refuse what could be read as an option, a command or a pattern before git runs. */
	const validate = (spec: MountSpec): Effect.Effect<void, MountGitError> =>
		Effect.gen(function* () {
			if (spec.url.trim() === "" || spec.url.startsWith("-") || CONTROL.test(spec.url)) {
				return yield* refuse(spec, `refusing the URL ${JSON.stringify(spec.url)}`);
			}
			if (/^(ext|fd)::/i.test(spec.url.trim())) {
				return yield* refuse(spec, "refusing a URL whose transport runs a command (ext:: or fd::)");
			}
			if (!path.isAbsolute(spec.path) || !path.isAbsolute(spec.superproject)) {
				return yield* refuse(spec, "the checkout path and the superproject must be absolute");
			}
			if (Option.isSome(spec.branch) && !GitRef.isBranchName(spec.branch.value)) {
				return yield* refuse(spec, `${JSON.stringify(spec.branch.value)} is not a branch name`);
			}
			if (spec.kind === "submodule") {
				const relative = relativeInside(spec);
				if (Option.isNone(relative)) return yield* refuse(spec, "a submodule must be inside the superproject");
				if (relative.value.startsWith("-")) return yield* refuse(spec, "a submodule path must not begin with '-'");
				if (spec.name.startsWith("-") || CONTROL.test(spec.name))
					return yield* refuse(spec, "refusing the submodule name");
			}
			if (Option.isSome(spec.sparse)) {
				for (const entry of spec.sparse.value) {
					const bad =
						entry.trim() === "" ||
						entry.startsWith("/") ||
						entry.startsWith("-") ||
						entry.startsWith("!") ||
						entry.split("/").some((segment) => segment === ".." || segment === ".") ||
						GLOB.test(entry) ||
						CONTROL.test(entry);
					if (bad)
						return yield* refuse(spec, `sparse entry ${JSON.stringify(entry)} is not a plain relative directory`);
				}
			}
		});

	// ---- reads: all inside the checkout, so all under the kit's untrusted mode ----

	const submoduleOf = (spec: MountSpec): Effect.Effect<Option.Option<SubmoduleState>, MountGitError> =>
		Option.match(relativeInside(spec), {
			onNone: () => Effect.succeed(Option.none<SubmoduleState>()),
			onSome: (relative) =>
				git
					.submoduleState(spec.superproject, relative)
					.pipe(untrusted, Effect.provide(services), Effect.mapError(fail(spec, "submodule-state"))),
		});

	/** The remote branch to compare against, or `""` when none can be named without the network. */
	const followedOffline = (spec: MountSpec, current: Option.Option<string>) =>
		Option.match(spec.branch, {
			onSome: (branch) => Effect.succeed(branch),
			onNone: () =>
				git.defaultBranch(spec.path, { remote: "origin" }).pipe(
					untrusted,
					Effect.map((found) => Option.getOrElse(found, () => Option.getOrElse(current, () => ""))),
					Effect.mapError(fail(spec, "default-branch")),
				),
		});

	const readState = (spec: MountSpec, following?: string): Effect.Effect<MountState, MountGitError> =>
		Effect.gen(function* () {
			const info = yield* fs.stat(spec.path).pipe(Effect.option);
			if (Option.isNone(info)) return { _tag: "Missing" } as const;
			if (info.value.type !== "Directory") return { _tag: "Directory" } as const;
			const entries = yield* fs.readDirectory(spec.path).pipe(Effect.mapError(fail(spec, "read-directory")));
			if (entries.length === 0) return { _tag: "Missing" } as const;
			const top = yield* git.repoRoot(spec.path).pipe(
				untrusted,
				Effect.map(Option.some),
				Effect.catchTag("NotARepositoryError", () => Effect.succeed(Option.none<string>())),
				Effect.mapError(fail(spec, "repo-root")),
			);
			const own =
				Option.isSome(top) &&
				(yield* Effect.zipWith(fs.realPath(spec.path), fs.realPath(top.value), (a, b) => a === b).pipe(
					Effect.orElseSucceed(() => false),
				));
			if (!own) return { _tag: "Directory" } as const;

			const work = yield* git.workTreeState(spec.path).pipe(untrusted, Effect.mapError(fail(spec, "work-tree-state")));
			const branch = Option.fromNullishOr(work.branch);
			const followed = following ?? (yield* followedOffline(spec, branch));
			const counts =
				followed === ""
					? { ahead: 0, behind: 0 }
					: yield* git.aheadBehind(spec.path, "HEAD", `origin/${followed}`).pipe(
							untrusted,
							// Never fetched: nothing to compare against yet.
							Effect.catchTag("UnknownRefError", () => Effect.succeed({ ahead: 0, behind: 0 })),
							Effect.mapError(fail(spec, "ahead-behind")),
						);

			let pin: Option.Option<{ readonly commit: string; readonly moved: boolean }> = Option.none();
			let urlMismatch: Option.Option<string> = Option.none();
			if (spec.kind === "submodule") {
				const sub = yield* submoduleOf(spec);
				if (Option.isSome(sub)) {
					if (sub.value.recorded !== undefined)
						pin = Option.some({ commit: sub.value.recorded, moved: sub.value.differs });
					if (!sameRemote(sub.value.entry.url, spec.url)) urlMismatch = Option.some(sub.value.entry.url);
				}
			}
			return {
				_tag: "Repository",
				head: work.head ?? "",
				branch,
				following: followed,
				ahead: counts.ahead,
				behind: counts.behind,
				dirty: work.staged || work.unstaged || work.conflicted || work.untracked,
				pin,
				urlMismatch,
			} as const;
		});

	// ---- writes ----

	/** The remote's default branch, asked of the network (a clone with `--branch`, or a submodule, may not know it). */
	const followedOnline = (spec: MountSpec, state: Extract<MountState, { _tag: "Repository" }>) =>
		state.following !== ""
			? Effect.succeed<Result.Result<string, string>>(Result.succeed(state.following))
			: refusable(git.remoteHead(spec.path, "origin").pipe(network)).pipe(
					Effect.map(
						Result.map((head) =>
							Option.match(head, { onNone: () => "", onSome: (ref) => ref.replace(/^refs\/heads\//, "") }),
						),
					),
					Effect.mapError(fail(spec, "remote-head")),
				);

	const fetchBranch = (spec: MountSpec, branch: string) =>
		refusable(
			git.fetch(spec.path, { ref: `+refs/heads/${branch}:refs/remotes/origin/${branch}` }).pipe(network, inCheckout),
		).pipe(Effect.mapError(fail(spec, "fetch")));

	/** What a sparse change did: skipped because the checkout is dirty, and what git left behind. */
	const applySparse = (spec: MountSpec, dirty: boolean) =>
		Effect.gen(function* () {
			const current = yield* git
				.sparseCheckoutList(spec.path)
				.pipe(untrusted, Effect.mapError(fail(spec, "sparse-list")));
			if (Option.isNone(spec.sparse)) {
				if (!current.enabled) return { skippedDirty: false, detail: Option.none<string>() };
				if (dirty) return { skippedDirty: true, detail: Option.none<string>() };
				yield* git.sparseCheckoutDisable(spec.path).pipe(inCheckout, Effect.mapError(fail(spec, "sparse-disable")));
				return { skippedDirty: false, detail: Option.none<string>() };
			}
			if (current.enabled && current.cone && sameSet(current.patterns, spec.sparse.value)) {
				return { skippedDirty: false, detail: Option.none<string>() };
			}
			if (dirty) return { skippedDirty: true, detail: Option.none<string>() };
			const result: SparseCheckoutSetResult = yield* git
				.sparseCheckoutSet(spec.path, spec.sparse.value.map(normaliseSparse), { cone: true })
				.pipe(inCheckout, Effect.mapError(fail(spec, "sparse-set")));
			const left = [...result.leftBehind, ...result.untrackedDirectories];
			return {
				skippedDirty: false,
				detail:
					left.length === 0
						? Option.none<string>()
						: Option.some(`left in place outside the sparse selection: ${left.join(", ")}`),
			};
		});

	const addExclude = (spec: MountSpec) =>
		Option.match(relativeInside(spec), {
			onNone: () => Effect.void,
			onSome: (relative) =>
				git.infoExcludeAdd(spec.superproject, `/${escapePattern(relative)}/`).pipe(
					Effect.provide(services),
					// A superproject that is not a repository has no exclude file to write.
					Effect.catchTag("NotARepositoryError", () => Effect.succeed(false)),
					Effect.mapError(fail(spec, "exclude")),
					Effect.asVoid,
				),
		});

	const inspect = (spec: MountSpec, options: { readonly fetch: boolean }): Effect.Effect<MountState, MountGitError> =>
		Effect.gen(function* () {
			yield* validate(spec);
			const before = yield* readState(spec);
			if (!options.fetch || before._tag !== "Repository") return before;
			const following = yield* followedOnline(spec, before);
			if (Result.isFailure(following) || following.success === "") return before;
			const fetched = yield* fetchBranch(spec, following.success);
			// An unreachable remote leaves the counts as last fetched.
			return Result.isFailure(fetched) ? before : yield* readState(spec, following.success);
		});

	const finish = (
		spec: MountSpec,
		action: MountAction,
		extra: { readonly reason?: SkipReason; readonly detail?: Option.Option<string> } = {},
	): Effect.Effect<MountOutcome, MountGitError> =>
		Effect.map(readState(spec), (state) => ({
			action,
			reason: Option.fromNullishOr(extra.reason),
			detail: extra.detail ?? Option.none(),
			state,
		}));

	/** Sparse reapplied after a step that left the checkout clean; folds the outcome. */
	const withSparse = (
		spec: MountSpec,
		action: MountAction,
		dirty: boolean,
	): Effect.Effect<MountOutcome, MountGitError> =>
		Effect.gen(function* () {
			const sparse = yield* applySparse(spec, dirty);
			return sparse.skippedDirty
				? yield* finish(spec, "skipped", { reason: "dirty" })
				: yield* finish(spec, action, { detail: sparse.detail });
		});

	/** `update`'s fast-forward flow, shared by `mount` of a present clone. */
	const advance = (
		spec: MountSpec,
		pre: Extract<MountState, { _tag: "Repository" }>,
	): Effect.Effect<MountOutcome, MountGitError> =>
		Effect.gen(function* () {
			const skip = (reason: SkipReason) => finish(spec, "skipped", { reason });
			if (pre.dirty) return yield* skip("dirty");
			if (Option.isNone(pre.branch) && spec.kind === "clone") return yield* skip("detached");
			const following = yield* followedOnline(spec, pre);
			if (Result.isFailure(following))
				return yield* finish(spec, "unavailable", { detail: Option.some(following.failure) });
			if (following.success === "")
				return yield* finish(spec, "unchanged", { detail: Option.some("no followed branch could be named") });
			if (Option.isSome(pre.branch) && pre.branch.value !== following.success) return yield* skip("other-branch");
			const fetched = yield* fetchBranch(spec, following.success);
			if (Result.isFailure(fetched))
				return yield* finish(spec, "unavailable", { detail: Option.some(fetched.failure) });
			const now = yield* readState(spec, following.success);
			if (now._tag !== "Repository") return yield* finish(spec, "skipped", { reason: "not-a-repository" });
			if (now.ahead > 0 && now.behind > 0) return yield* skip("diverged");
			if (now.ahead > 0) return yield* skip("ahead");
			const moves = now.behind > 0;
			if (moves) {
				const merged = yield* git.mergeFastForward(spec.path, `origin/${following.success}`).pipe(
					inCheckout,
					Effect.map(() => "done" as SkipReason | "done"),
					Effect.catchTag("FastForwardRefusedError", () => Effect.succeed<SkipReason | "done">("diverged")),
					Effect.catchTag("DirtyWorktreeError", () => Effect.succeed<SkipReason | "done">("dirty")),
					Effect.mapError(fail(spec, "merge-fast-forward")),
				);
				if (merged !== "done") return yield* skip(merged);
			}
			let action: MountAction = moves ? "fast-forwarded" : "unchanged";
			if (spec.kind === "submodule") {
				const pinMoved = Option.exists(now.pin, (pin) => pin.moved);
				if (moves || pinMoved) {
					yield* Option.match(relativeInside(spec), {
						onNone: () => Effect.void,
						onSome: (relative) =>
							git.add(spec.superproject, [relative]).pipe(Effect.mapError(fail(spec, "stage-gitlink"))),
					});
					action = "pinned";
				}
			}
			return yield* withSparse(spec, action, false);
		});

	const mountClone = (spec: MountSpec, state: MountState) =>
		Effect.gen(function* () {
			if (state._tag === "Repository") {
				yield* addExclude(spec);
				return yield* advance(spec, state);
			}
			if (state._tag === "Directory") {
				const info = yield* fs.stat(spec.path).pipe(Effect.option);
				// A file in the way is git's to refuse (a typed failure); a directory of other things is not ours.
				if (Option.exists(info, (found) => found.type === "Directory")) {
					return yield* finish(spec, "skipped", { reason: "not-a-repository" });
				}
			}
			const cloned = yield* refusable(
				git
					.clone(spec.superproject, {
						url: spec.url,
						directory: spec.path,
						...(Option.isSome(spec.branch) ? { branch: spec.branch.value } : {}),
						...(Option.isSome(spec.sparse) ? { sparse: true } : {}),
					})
					.pipe(network),
			).pipe(Effect.mapError(fail(spec, "clone")));
			if (Result.isFailure(cloned)) return yield* finish(spec, "unavailable", { detail: Option.some(cloned.failure) });
			const sparse = yield* applySparse(spec, false);
			yield* addExclude(spec);
			return yield* finish(spec, "cloned", { detail: sparse.detail });
		});

	const mountSubmodule = (spec: MountSpec, state: MountState) =>
		Effect.gen(function* () {
			const relative = yield* Option.match(relativeInside(spec), {
				onNone: () => refuse(spec, "a submodule must be inside the superproject"),
				onSome: (value) => Effect.succeed(value),
			});
			const registered = yield* submoduleOf(spec);
			if (Option.isSome(registered) && !sameRemote(registered.value.entry.url, spec.url)) {
				return yield* finish(spec, "skipped", { reason: "url-mismatch" });
			}
			if (Option.isSome(registered) && registered.value.initialized && state._tag === "Repository") {
				return yield* withSparse(spec, "unchanged", state.dirty);
			}
			if (state._tag === "Directory") return yield* finish(spec, "skipped", { reason: "not-a-repository" });
			if (Option.isSome(registered)) {
				const updated = yield* refusable(
					git.submoduleUpdate(spec.superproject, { init: true, paths: [relative] }).pipe(network),
				).pipe(Effect.mapError(fail(spec, "submodule-update")));
				if (Result.isFailure(updated))
					return yield* finish(spec, "unavailable", { detail: Option.some(updated.failure) });
				return yield* withSparse(spec, "initialized", false);
			}
			const added = yield* refusable(
				git
					.submoduleAdd(spec.superproject, {
						url: spec.url,
						path: relative,
						name: spec.name,
						...(Option.isSome(spec.branch) ? { branch: spec.branch.value } : {}),
					})
					.pipe(network),
			).pipe(Effect.mapError(fail(spec, "submodule-add")));
			if (Result.isFailure(added)) return yield* finish(spec, "unavailable", { detail: Option.some(added.failure) });
			return yield* withSparse(spec, "added", false);
		});

	const mount = Effect.fn("MountPlumbing.mount")(function* (spec: MountSpec) {
		yield* validate(spec);
		// The state read comes first, so a checkout the untrusted mode cannot be applied to stops before any write.
		const state = yield* readState(spec);
		return yield* spec.kind === "clone" ? mountClone(spec, state) : mountSubmodule(spec, state);
	});

	const update = Effect.fn("MountPlumbing.update")(function* (spec: MountSpec) {
		yield* validate(spec);
		const state = yield* readState(spec);
		if (state._tag !== "Repository") return yield* finish(spec, "skipped", { reason: "not-a-repository" });
		if (Option.isSome(state.urlMismatch)) return yield* finish(spec, "skipped", { reason: "url-mismatch" });
		return yield* advance(spec, state);
	});

	return {
		inspect: Effect.fn("MountPlumbing.inspect")(inspect),
		mount,
		update,
	};
});

/**
 * The only module that runs git commands which change a checkout: clone, submodule add, fast-forward, sparse selection
 * and the gitlink stage. Its input is plain plumbing (a {@link MountSpec}); a later task maps okfit's bundle set onto it.
 *
 * @remarks
 * Reads inside a checkout run in the kit's untrusted-repository mode (the checkout is another repository's content), so
 * a config it carries cannot run a program on `inspect`; when the mode cannot be applied the call fails with
 * `MountGitError` before any write. Writes are never wrapped in it. A skip is a returned outcome, never an error, and
 * leaves the checkout's working tree untouched. An access refusal (no such repository, no credentials, unreachable) is
 * the `unavailable` action on the success channel; every other git failure is `MountGitError`.
 *
 * @public
 */
export class MountPlumbing extends Context.Service<
	MountPlumbing,
	{
		/** Where the checkout stands; with `fetch: false` no network command runs. */
		readonly inspect: (
			spec: MountSpec,
			options: { readonly fetch: boolean },
		) => Effect.Effect<MountState, MountGitError>;
		/** Puts the checkout there. A submodule is never moved off its pinned commit. */
		readonly mount: (spec: MountSpec) => Effect.Effect<MountOutcome, MountGitError>;
		/** Fast-forwards the checkout to the followed branch; a submodule's gitlink is staged, never committed. */
		readonly update: (spec: MountSpec) => Effect.Effect<MountOutcome, MountGitError>;
	}
>()("okfit/MountPlumbing") {
	/** Bind to a const once; each call of a layer-returning function would build twice. */
	static readonly layer: Layer.Layer<MountPlumbing, never, Git | FileSystem.FileSystem | Path.Path> = Layer.effect(
		this,
		make,
	);
}
