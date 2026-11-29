import type { SparseCheckoutSetResult, SubmoduleState } from "@effected/git";
import { Git, GitCommandError, GitFile, GitRef, GitRemote } from "@effected/git";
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
	/**
	 * Absolute, already placed by the boundary resolver: the caller must have confined it (no link out of the project, not
	 * the superproject itself); this module checks its shape, not where it points.
	 */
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
			/**
			 * The URL the checkout is wired to when it names another repository than `spec.url`: its own `origin` (clone and
			 * submodule) or, for a submodule, the `.gitmodules` entry. Credentials are redacted. `Some("")` means the
			 * checkout has no `origin` remote at all.
			 */
			readonly urlMismatch: Option.Option<string>;
			/**
			 * Keys the checkout's OWN git config (local and worktree scope) sets that okfit cannot neutralise on a write: a
			 * rewrite (`url.*.insteadOf`), proxy, credential helper, filter, or an `include` that could pull any of them in.
			 * Names only, credentials in a key redacted, never values. Empty when clean; a checkout with any is left alone.
			 */
			readonly localConfig: ReadonlyArray<string>;
			/** The operation in progress (`merge`, `rebase`, `cherry-pick`, `revert`, `bisect`), when the git directory says so. */
			readonly operation: Option.Option<string>;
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
export type MountSkipReason =
	| "dirty"
	| "ahead"
	| "diverged"
	| "other-branch"
	| "detached"
	| "url-mismatch"
	| "not-a-repository"
	/** A merge, rebase, cherry-pick, revert or bisect is in progress; `detail` names it. */
	| "in-progress"
	/** The sparse change would remove ignored files from the working tree; `detail` names some. */
	| "ignored-files"
	/** The checkout's own git config sets a rewrite, proxy, credential helper, filter or include; `detail` names the keys. */
	| "local-config"
	/** HEAD has no commit yet, so there is nothing to compare or fast-forward. */
	| "unborn"
	/** Neither `spec.branch` nor the remote's default branch could be named. */
	| "no-followed-branch";

/**
 * The result of a `mount` or `update`: the action, why it was skipped, a one-line detail, and the state afterwards.
 *
 * @public
 */
export interface MountOutcome {
	readonly action: MountAction;
	readonly reason: Option.Option<MountSkipReason>;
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
const HOOKS_OFF = { "core.hooksPath": "/dev/null" } as const;
const network = Git.withRunOptions({
	config: { "protocol.ext.allow": "never", "protocol.fd.allow": "never", ...HOOKS_OFF },
});
/**
 * `fetch` and `merge` inside a checkout refresh its index, which runs the program its `core.fsmonitor` names, and run
 * the hooks a checkout's own `.git/hooks` holds. The untrusted mode is for reads (it empties filters), so the writes
 * that run in a checkout close these two vectors, and nothing more.
 * TODO(effected): replace with the kit's write-safe untrusted mode when it ships.
 */
const inCheckout = Git.withRunOptions({ config: { "core.fsmonitor": "false", ...HOOKS_OFF } });

const GLOB = /[*?[\]{}\\!]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** Credentials in a URL never reach a message or a detail. */
const redactUrl = (text: string): string => text.replace(/(\/\/)[^/@\s]*@/g, "$1<redacted>@");

/** git's own line for a refusal: the last `fatal:`/`ssh:` line that is not a wrapper, with no local path and no credential. */
const refusalDetail = (error: GitCommandError, scrub: (text: string) => string): string => {
	const lines = error.stderr
		.split("\n")
		.map((line) => line.trim())
		.filter(
			(line) =>
				line !== "" &&
				!/^(Cloning into|remote:|fatal: Could not read from remote|fatal: clone of|Please make sure|and the repository exists)/.test(
					line,
				),
		);
	const picked = [...lines].reverse().find((line) => /^(fatal|ssh|error):/.test(line)) ?? lines[0];
	return scrub(picked ?? error.access ?? "the remote refused access");
};

/** Names git's list can spell several ways: collapse separators, drop duplicates and entries an ancestor already covers. */
const canonicalSparse = (list: ReadonlyArray<string>): ReadonlyArray<string> => {
	const names = [
		...new Set(
			list
				.map((entry) =>
					entry
						.split("/")
						.filter((segment) => segment !== "")
						.join("/"),
				)
				.filter((entry) => entry !== ""),
		),
	].sort();
	return names.filter((entry) => !names.some((other) => other !== entry && entry.startsWith(`${other}/`)));
};

const sameSet = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean => {
	const left = canonicalSparse(a);
	const right = canonicalSparse(b);
	return left.length === right.length && left.every((entry, index) => entry === right[index]);
};

/** The path a local remote names (`/srv/x.git`, `file:///srv/x.git`), or none for a network remote. */
const localPathOf = (url: string): Option.Option<string> => {
	const text = url.trim();
	if (text.startsWith("file://")) return Option.some(text.slice("file://".length));
	return text.startsWith("/") ? Option.some(text) : Option.none();
};

/** Two network remotes name one repository: a trailing `/` and `.git` do not matter, case and scheme spelling are the kit's. */
const sameNetworkRemote = (a: string, b: string): boolean => {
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

/** The keys of a checkout's own git config that okfit cannot neutralise on a write (matched on git's lower-cased names). */
const OFFENDING_KEYS: ReadonlyArray<RegExp> = [
	/^url\..+\.(insteadof|pushinsteadof)$/is,
	/^core\.gitproxy$/i,
	/^credential\.helper$/i,
	/^credential\..+\.helper$/is,
	/^filter\..+\.(clean|smudge|process)$/is,
	/^remote\..+\.proxy$/is,
	/^http\.proxy$/i,
	/^http\..+\.proxy$/is,
	// `git config --local --list` does not expand includes, so an include is itself the key to refuse.
	/^include\.path$/i,
	/^includeif\..+\.path$/is,
];

const escapePattern = (text: string): string => text.replace(/[\\*?[\]]/g, "\\$&");

const OPERATIONS: ReadonlyArray<readonly [string, string]> = [
	["MERGE_HEAD", "merge"],
	["rebase-merge", "rebase"],
	["rebase-apply", "rebase"],
	["CHERRY_PICK_HEAD", "cherry-pick"],
	["REVERT_HEAD", "revert"],
	["BISECT_LOG", "bisect"],
];

type Repository = Extract<MountState, { _tag: "Repository" }>;

interface SparseStep {
	/** Set when the change was not made, and why. */
	readonly skip: Option.Option<{ readonly reason: MountSkipReason; readonly detail: Option.Option<string> }>;
	readonly detail: Option.Option<string>;
}

const make = Effect.gen(function* () {
	const git = yield* Git;
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const services = yield* Effect.context<Services>();

	/** Strips credentials and the checkout's own absolute paths from text a caller will read. */
	const scrubber = (spec: MountSpec) => (text: string) =>
		redactUrl(text).split(spec.path).join("<checkout>").split(spec.superproject).join("<superproject>");
	const fail = (spec: MountSpec, operation: string) => (cause: { readonly message: string }) =>
		new MountGitError({ checkout: spec.path, operation, message: scrubber(spec)(cause.message) });
	const refuse = (spec: MountSpec, message: string) =>
		Effect.fail(new MountGitError({ checkout: spec.path, operation: "validate", message }));

	/** Runs `self`; an access refusal becomes a failed `Result` carrying git's line, anything else stays a failure. */
	const refusable = <A, E, R>(
		spec: MountSpec,
		self: Effect.Effect<A, E, R>,
	): Effect.Effect<Result.Result<A, string>, E, R> =>
		self.pipe(
			Effect.map((a): Result.Result<A, string> => Result.succeed(a)),
			Effect.catch((e) =>
				e instanceof GitCommandError && e.access !== undefined
					? Effect.succeed<Result.Result<A, string>>(Result.fail(refusalDetail(e, scrubber(spec))))
					: Effect.fail(e),
			),
		);

	const relativeInside = (spec: MountSpec): Option.Option<string> => {
		const relative = path.relative(spec.superproject, spec.path);
		return relative === "" || relative.split(path.sep)[0] === ".." || path.isAbsolute(relative)
			? Option.none()
			: Option.some(relative);
	};

	/** Every argument is data from config: refuse what could be read as an option, a command or a pattern before git runs. */
	const validate = (spec: MountSpec): Effect.Effect<void, MountGitError> =>
		Effect.gen(function* () {
			if (spec.url.trim() === "" || spec.url.startsWith("-") || CONTROL.test(spec.url)) {
				return yield* refuse(spec, `refusing the URL ${JSON.stringify(redactUrl(spec.url))}`);
			}
			if (/^(ext|fd)::/i.test(spec.url.trim())) {
				return yield* refuse(spec, "refusing a URL whose transport runs a command (ext:: or fd::)");
			}
			if (!path.isAbsolute(spec.path) || !path.isAbsolute(spec.superproject)) {
				return yield* refuse(spec, "the checkout path and the superproject must be absolute");
			}
			if (CONTROL.test(spec.path) || CONTROL.test(spec.superproject)) {
				return yield* refuse(spec, "the checkout path and the superproject must not hold control characters");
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

	/** Only "nothing there" is absence; any other failure to look is an error, never a reason to clone. */
	const statOption = (spec: MountSpec, target: string) =>
		fs.stat(target).pipe(
			Effect.map(Option.some),
			Effect.catch((error) => (error.reason._tag === "NotFound" ? Effect.succeed(Option.none()) : Effect.fail(error))),
			Effect.mapError(fail(spec, "stat")),
		);

	const exists = (spec: MountSpec, target: string) => fs.exists(target).pipe(Effect.mapError(fail(spec, "exists")));

	/** Whether two remotes name one repository. Local paths compare by real path; `.git` is never stripped from one. */
	const sameRemote = (a: string, b: string): Effect.Effect<boolean> =>
		Effect.gen(function* () {
			const left = localPathOf(a);
			const right = localPathOf(b);
			if (Option.isNone(left) && Option.isNone(right)) return sameNetworkRemote(a, b);
			if (Option.isNone(left) || Option.isNone(right)) return false;
			const trim = (text: string) => (text.length > 1 ? text.replace(/\/+$/, "") : text);
			if (trim(left.value) === trim(right.value)) return true;
			const real = (target: string) => fs.realPath(target).pipe(Effect.option);
			const [x, y] = yield* Effect.all([real(trim(left.value)), real(trim(right.value))]);
			return Option.isSome(x) && Option.isSome(y) && x.value === y.value;
		});

	/** What the checkout's own config (local, and worktree when it is enabled) sets that a write cannot neutralise. */
	const localConfigKeys = (spec: MountSpec): Effect.Effect<ReadonlyArray<string>, MountGitError> =>
		Effect.gen(function* () {
			const local = yield* git
				.configList(spec.path, { scope: "local" })
				.pipe(untrusted, Effect.mapError(fail(spec, "config-list")));
			const keys = local.map((entry) => entry.key);
			if (keys.some((key) => key.toLowerCase() === "extensions.worktreeconfig")) {
				const worktree = yield* git
					.configList(spec.path, { scope: "worktree" })
					.pipe(untrusted, Effect.mapError(fail(spec, "config-list")));
				keys.push(...worktree.map((entry) => entry.key));
			}
			return [
				...new Set(keys.filter((key) => OFFENDING_KEYS.some((pattern) => pattern.test(key))).map(redactUrl)),
			].sort();
		});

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

	/** The operation a checkout is stopped in the middle of, read from its git directory (not assumed to be `<path>/.git`). */
	const operationOf = (spec: MountSpec, commonDir: string): Effect.Effect<Option.Option<string>, MountGitError> =>
		Effect.gen(function* () {
			const dirs = [commonDir];
			const dotGit = path.join(spec.path, ".git");
			const info = yield* statOption(spec, dotGit);
			if (Option.exists(info, (found) => found.type === "File")) {
				const text = yield* fs.readFileString(dotGit).pipe(Effect.mapError(fail(spec, "read-gitfile")));
				const parsed = GitFile.parseResult(text);
				if (Result.isSuccess(parsed)) dirs.push(path.resolve(spec.path, parsed.success.gitdir));
			}
			for (const dir of dirs) {
				for (const [name, operation] of OPERATIONS) {
					if (yield* exists(spec, path.join(dir, name))) return Option.some(operation);
				}
			}
			return Option.none<string>();
		});

	const readState = (spec: MountSpec, following?: string): Effect.Effect<MountState, MountGitError> =>
		Effect.gen(function* () {
			const info = yield* statOption(spec, spec.path);
			if (Option.isNone(info)) return { _tag: "Missing" } as const;
			if (info.value.type !== "Directory") return { _tag: "Directory" } as const;
			const entries = yield* fs.readDirectory(spec.path).pipe(Effect.mapError(fail(spec, "read-directory")));
			if (entries.length === 0) return { _tag: "Missing" } as const;
			// None for a directory outside any repository, and for a bare repository: neither is a work tree.
			const identity = yield* git.treeIdentity(spec.path).pipe(untrusted, Effect.mapError(fail(spec, "tree-identity")));
			const own =
				Option.isSome(identity) &&
				(yield* Effect.zipWith(fs.realPath(spec.path), fs.realPath(identity.value.toplevel), (a, b) => a === b).pipe(
					Effect.orElseSucceed(() => false),
				));
			if (!own || Option.isNone(identity)) return { _tag: "Directory" } as const;

			const operation = yield* operationOf(spec, identity.value.commonDir);
			const work = yield* git.workTreeState(spec.path).pipe(untrusted, Effect.mapError(fail(spec, "work-tree-state")));
			const branch = Option.fromNullishOr(work.branch);
			const followed = following ?? (yield* followedOffline(spec, branch));
			const counts =
				followed === "" || work.head === undefined
					? { ahead: 0, behind: 0 }
					: yield* git.aheadBehind(spec.path, "HEAD", `origin/${followed}`).pipe(
							untrusted,
							// Never fetched: nothing to compare against yet.
							Effect.catchTag("UnknownRefError", () => Effect.succeed({ ahead: 0, behind: 0 })),
							Effect.mapError(fail(spec, "ahead-behind")),
						);

			// The checkout's own origin, never trusted to be what the spec says: update fetches from `spec.url` alone.
			const origin = yield* git
				.remoteUrl(spec.path, { remote: "origin" })
				.pipe(untrusted, Effect.mapError(fail(spec, "remote-url")));
			let urlMismatch: Option.Option<string> = Option.none();
			if (Option.isNone(origin)) urlMismatch = Option.some("");
			else if (!(yield* sameRemote(origin.value, spec.url))) urlMismatch = Option.some(redactUrl(origin.value));
			let pin: Option.Option<{ readonly commit: string; readonly moved: boolean }> = Option.none();
			if (spec.kind === "submodule") {
				const sub = yield* submoduleOf(spec);
				if (Option.isSome(sub)) {
					if (sub.value.recorded !== undefined)
						pin = Option.some({ commit: sub.value.recorded, moved: sub.value.differs });
					if (Option.isNone(urlMismatch) && !(yield* sameRemote(sub.value.entry.url, spec.url)))
						urlMismatch = Option.some(redactUrl(sub.value.entry.url));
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
				localConfig: yield* localConfigKeys(spec),
				operation,
			} as const;
		});

	// ---- writes (and the fetch: a write path, because it updates refs and runs what a checkout's config names) ----

	/** The remote's default branch, asked of the network (a clone with `--branch`, or a submodule, may not know it). */
	const followedOnline = (spec: MountSpec, state: Repository) =>
		state.following !== ""
			? Effect.succeed<Result.Result<string, string>>(Result.succeed(state.following))
			: refusable(spec, git.remoteHead(spec.path, spec.url).pipe(network, inCheckout)).pipe(
					Effect.map(
						Result.map((head) =>
							Option.match(head, { onNone: () => "", onSome: (ref) => ref.replace(/^refs\/heads\//, "") }),
						),
					),
					Effect.mapError(fail(spec, "remote-head")),
				);

	/** Names `spec.url` and an explicit refspec, never the remote `origin`: its `uploadpack` and `fetch` settings are not consulted. */
	const fetchBranch = (spec: MountSpec, branch: string) =>
		refusable(
			spec,
			git
				.fetch(spec.path, { remote: spec.url, ref: `+refs/heads/${branch}:refs/remotes/origin/${branch}` })
				.pipe(network, inCheckout),
		).pipe(Effect.mapError(fail(spec, "fetch")));

	/** How many ignored paths the message needs: five to name, one more to know there are more. */
	const IGNORED_LIMIT = 6;

	/**
	 * Ignored files git would delete when a sparse change drops their directory: every file in the working tree that is
	 * outside the new cone and not tracked. Untracked files that are not ignored are caught earlier as `dirty`, so what is
	 * left is ignored. Symbolic links are listed, never followed; a nested repository (a directory with its own `.git`) is
	 * one path and is never entered. The walk stops at {@link IGNORED_LIMIT} paths: `complete` is false then, and the
	 * count is a lower bound.
	 *
	 * Limit: a tracked file with the skip-worktree or assume-unchanged bit and a local edit, in a directory the change
	 * drops, is not seen. The kit's `lsFiles` carries no index flags. TODO(effected): `git ls-files -v -z` (tags `S` and
	 * `h`/`s`) would close it.
	 */
	const ignoredOutsideCone = (spec: MountSpec, wanted: ReadonlyArray<string>) =>
		Effect.gen(function* () {
			const entries = yield* git.lsFiles(spec.path).pipe(untrusted, Effect.mapError(fail(spec, "ls-files")));
			const trackedFiles = new Set(entries.map((entry) => entry.path));
			const trackedDirs = new Set<string>();
			for (const entry of entries) {
				const parts = entry.path.split("/");
				for (let index = 1; index < parts.length; index++) trackedDirs.add(parts.slice(0, index).join("/"));
			}
			const wholly = (dir: string) => wanted.some((entry) => dir === entry || dir.startsWith(`${entry}/`));
			const filesKept = (dir: string) =>
				dir === "" || wholly(dir) || wanted.some((entry) => entry.startsWith(`${dir}/`));
			const found: Array<string> = [];
			const full = () => found.length >= IGNORED_LIMIT;
			const walk = (dir: string): Effect.Effect<void, MountGitError> =>
				Effect.gen(function* () {
					const names = yield* fs
						.readDirectory(dir === "" ? spec.path : path.join(spec.path, dir))
						.pipe(Effect.mapError(fail(spec, "read-directory")));
					for (const name of names) {
						if (full()) return;
						if (dir === "" && name === ".git") continue;
						const child = dir === "" ? name : `${dir}/${name}`;
						if (trackedFiles.has(child)) continue;
						const absolute = path.join(spec.path, child);
						const isLink = yield* fs.readLink(absolute).pipe(
							Effect.map(() => true),
							Effect.orElseSucceed(() => false),
						);
						const isDirectory =
							!isLink &&
							(trackedDirs.has(child) ||
								(yield* fs.stat(absolute).pipe(
									Effect.map((stat) => stat.type === "Directory"),
									Effect.orElseSucceed(() => false),
								)));
						if (isDirectory) {
							if (wholly(child)) continue;
							const nested = !trackedDirs.has(child) && (yield* exists(spec, path.join(absolute, ".git")));
							if (nested) found.push(`${child}/`);
							else yield* walk(child);
						} else if (!filesKept(dir)) {
							found.push(child);
						}
					}
				});
			yield* walk("");
			return { paths: found, complete: !full() };
		});

	/** What a sparse change did: skipped (dirty, or it would delete ignored files), and what git left behind. */
	const applySparse = (spec: MountSpec, dirty: boolean): Effect.Effect<SparseStep, MountGitError> =>
		Effect.gen(function* () {
			const nothing = { skip: Option.none(), detail: Option.none<string>() } as const;
			const skipFor = (reason: MountSkipReason, detail: Option.Option<string> = Option.none()): SparseStep => ({
				skip: Option.some({ reason, detail }),
				detail: Option.none(),
			});
			const current = yield* git
				.sparseCheckoutList(spec.path)
				.pipe(untrusted, Effect.mapError(fail(spec, "sparse-list")));
			if (Option.isNone(spec.sparse)) {
				if (!current.enabled) return nothing;
				if (dirty) return skipFor("dirty");
				yield* git.sparseCheckoutDisable(spec.path).pipe(inCheckout, Effect.mapError(fail(spec, "sparse-disable")));
				return nothing;
			}
			if (current.enabled && current.cone && sameSet(current.patterns, spec.sparse.value)) return nothing;
			if (dirty) return skipFor("dirty");
			const wanted = canonicalSparse(spec.sparse.value);
			const removes =
				!current.enabled ||
				!current.cone ||
				canonicalSparse(current.patterns).some(
					(entry) => !wanted.some((keep) => entry === keep || entry.startsWith(`${keep}/`)),
				);
			if (removes) {
				const ignored = yield* ignoredOutsideCone(spec, wanted);
				if (ignored.paths.length > 0) {
					const shown = ignored.paths.slice(0, 5).join(", ");
					const count = ignored.complete ? String(ignored.paths.length) : `at least ${String(ignored.paths.length)}`;
					const more = ignored.paths.length > 5 ? ", and more" : "";
					return skipFor(
						"ignored-files",
						Option.some(`${count} ignored file(s) would be removed from the working tree: ${shown}${more}`),
					);
				}
			}
			const result: SparseCheckoutSetResult = yield* git
				.sparseCheckoutSet(spec.path, wanted, { cone: true })
				.pipe(inCheckout, Effect.mapError(fail(spec, "sparse-set")));
			const left = [...result.leftBehind, ...result.untrackedDirectories];
			return {
				skip: Option.none(),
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
			// `fetch: true` is a write path: it never runs against a checkout wired to some other remote.
			if (
				!options.fetch ||
				before._tag !== "Repository" ||
				Option.isSome(before.urlMismatch) ||
				before.localConfig.length > 0
			)
				return before;
			const following = yield* followedOnline(spec, before);
			if (Result.isFailure(following) || following.success === "") return before;
			const fetched = yield* fetchBranch(spec, following.success);
			// An unreachable remote leaves the counts as last fetched.
			return Result.isFailure(fetched) ? before : yield* readState(spec, following.success);
		});

	const finish = (
		spec: MountSpec,
		action: MountAction,
		extra: { readonly reason?: MountSkipReason; readonly detail?: Option.Option<string> } = {},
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
			return Option.isSome(sparse.skip)
				? yield* finish(spec, "skipped", sparse.skip.value)
				: yield* finish(spec, action, { detail: sparse.detail });
		});

	/** The skips every present checkout shares, in the order they are checked; `None` when the checkout may be touched. */
	const guard = (
		pre: Repository,
	): Option.Option<{ readonly reason: MountSkipReason; readonly detail?: Option.Option<string> }> => {
		if (Option.isSome(pre.operation)) return Option.some({ reason: "in-progress", detail: pre.operation });
		if (pre.localConfig.length > 0) {
			const shown = pre.localConfig.slice(0, 5).join(", ");
			const more = pre.localConfig.length > 5 ? `, and ${String(pre.localConfig.length - 5)} more` : "";
			return Option.some({
				reason: "local-config",
				detail: Option.some(`the checkout's own git config sets ${shown}${more}`),
			});
		}
		if (Option.isSome(pre.urlMismatch)) return Option.some({ reason: "url-mismatch" });
		return Option.none();
	};

	/** `update`'s fast-forward flow, shared by `mount` of a present clone. */
	const advance = (spec: MountSpec, pre: Repository): Effect.Effect<MountOutcome, MountGitError> =>
		Effect.gen(function* () {
			const skip = (reason: MountSkipReason, detail?: Option.Option<string>) =>
				finish(spec, "skipped", detail === undefined ? { reason } : { reason, detail });
			const guarded = guard(pre);
			if (Option.isSome(guarded)) return yield* skip(guarded.value.reason, guarded.value.detail);
			if (pre.dirty) return yield* skip("dirty");
			if (Option.isNone(pre.branch) && spec.kind === "clone") return yield* skip("detached");
			if (pre.head === "") return yield* skip("unborn");
			const following = yield* followedOnline(spec, pre);
			if (Result.isFailure(following))
				return yield* finish(spec, "unavailable", { detail: Option.some(following.failure) });
			if (following.success === "") return yield* skip("no-followed-branch");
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
					Effect.map(() => "done" as MountSkipReason | "done"),
					Effect.catchTag("FastForwardRefusedError", () => Effect.succeed<MountSkipReason | "done">("diverged")),
					Effect.catchTag("DirtyWorktreeError", () => Effect.succeed<MountSkipReason | "done">("dirty")),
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
				const outcome = yield* advance(spec, state);
				// A skipped or unavailable outcome writes nothing anywhere, the superproject's exclude file included.
				if (outcome.action === "unchanged" || outcome.action === "fast-forwarded") yield* addExclude(spec);
				return outcome;
			}
			if (state._tag === "Directory") {
				const info = yield* statOption(spec, spec.path);
				// A file in the way is git's to refuse (a typed failure); a directory of other things is not ours.
				if (Option.exists(info, (found) => found.type === "Directory")) {
					return yield* finish(spec, "skipped", { reason: "not-a-repository" });
				}
			}
			const cloned = yield* refusable(
				spec,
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

	/** What a failed `submodule add` left, named relative to the superproject. Nothing is ever removed here. */
	const leftBehind = (spec: MountSpec, relative: string, pathExisted: boolean, modulesExisted: boolean) =>
		Effect.gen(function* () {
			const common = yield* git.commonDir(spec.superproject).pipe(untrusted, Effect.option);
			const left: Array<string> = [];
			if (!pathExisted && (yield* fs.exists(spec.path).pipe(Effect.orElseSucceed(() => false)))) left.push(relative);
			if (Option.isSome(common) && !modulesExisted) {
				const modules = path.join(common.value, "modules", spec.name);
				if (yield* fs.exists(modules).pipe(Effect.orElseSucceed(() => false)))
					left.push(path.relative(spec.superproject, modules));
			}
			return left;
		});

	const mountSubmodule = (spec: MountSpec, state: MountState) =>
		Effect.gen(function* () {
			const relative = yield* Option.match(relativeInside(spec), {
				onNone: () => refuse(spec, "a submodule must be inside the superproject"),
				onSome: (value) => Effect.succeed(value),
			});
			const registered = yield* submoduleOf(spec);
			if (Option.isSome(registered) && !(yield* sameRemote(registered.value.entry.url, spec.url))) {
				return yield* finish(spec, "skipped", { reason: "url-mismatch" });
			}
			if (Option.isSome(registered) && registered.value.initialized && state._tag === "Repository") {
				const guarded = guard(state);
				if (Option.isSome(guarded)) return yield* finish(spec, "skipped", guarded.value);
				return yield* withSparse(spec, "unchanged", state.dirty);
			}
			if (state._tag === "Directory") return yield* finish(spec, "skipped", { reason: "not-a-repository" });
			if (Option.isSome(registered)) {
				const updated = yield* refusable(
					spec,
					git.submoduleUpdate(spec.superproject, { init: true, paths: [relative] }).pipe(network),
				).pipe(Effect.mapError(fail(spec, "submodule-update")));
				if (Result.isFailure(updated))
					return yield* finish(spec, "unavailable", { detail: Option.some(updated.failure) });
				return yield* withSparse(spec, "initialized", false);
			}
			const pathExisted = yield* exists(spec, spec.path);
			const common = yield* git.commonDir(spec.superproject).pipe(untrusted, Effect.option);
			const modulesExisted = Option.isSome(common)
				? yield* exists(spec, path.join(common.value, "modules", spec.name))
				: false;
			const added = yield* refusable(
				spec,
				git
					.submoduleAdd(spec.superproject, {
						url: spec.url,
						path: relative,
						name: spec.name,
						...(Option.isSome(spec.branch) ? { branch: spec.branch.value } : {}),
					})
					.pipe(network),
			).pipe(
				Effect.catch((error) =>
					leftBehind(spec, relative, pathExisted, modulesExisted).pipe(
						Effect.flatMap((left) =>
							Effect.fail(
								new MountGitError({
									checkout: spec.path,
									operation: "submodule-add",
									message:
										left.length === 0
											? scrubber(spec)(error.message)
											: `${scrubber(spec)(error.message)}; the failed add left ${left.join(" and ")} behind and nothing was removed: ` +
												`clear it with \`git submodule deinit -f -- ${relative}\` and by deleting those paths by hand`,
								}),
							),
						),
					),
				),
			);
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
 * a config it carries cannot run a program on a read; when the mode cannot be applied the call fails with
 * `MountGitError` before any write. A skip is a returned outcome, never an error, and leaves the checkout's working
 * tree untouched. An access refusal (no such repository, no credentials, unreachable) is the `unavailable` action on
 * the success channel; every other git failure is `MountGitError`.
 *
 * **Writes are not read-only, and `inspect({ fetch: true })` is one of them.** Every fetch, merge and sparse change in
 * a checkout runs with `core.fsmonitor=false` and `core.hooksPath=/dev/null`: okfit's automated mount and update run
 * NO hooks in a mounted checkout, the user's own included. A fetch names the spec's URL and an explicit refspec, never
 * the remote `origin`, so `remote.origin.uploadpack` and `remote.origin.fetch` are not consulted, and a checkout whose
 * `origin` is not the spec's URL is skipped as `url-mismatch`. Network calls also close the `ext::` and `fd::`
 * transports.
 *
 * **A checkout whose own git config sets a rewrite, proxy, credential helper or filter is left alone; update it by
 * hand.** The local and worktree config is read before any fetch or write on a present checkout (and `inspect`
 * reports the keys as `localConfig`): `url.*.insteadOf`, `core.gitProxy`, `credential.helper`, `filter.*.clean`,
 * `filter.*.smudge`, `filter.*.process`, `remote.*.proxy`, `http.proxy` and any `include`. `mount` and `update` skip it as `local-config` and
 * `inspect({ fetch: true })` does not fetch. A checkout okfit made itself has none of these. Programs configured in the
 * USER's global or system git config (their own credential helper, their own git-lfs filter) run as usual: they are
 * the user's own. TODO(effected): the kit's write-safe untrusted mode would be defence in depth here.
 *
 * **Limits.** A fast-forward that overwrites an ignored file the remote now tracks is git's own contract and is not
 * guarded (a sparse change that would delete ignored files, in contrast, is skipped as `ignored-files`). A tracked
 * file with the skip-worktree or assume-unchanged bit and a local edit, in a directory a sparse change drops, is not
 * seen (the kit's `lsFiles` reports no index flags).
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
		/**
		 * Fast-forwards the checkout to the followed branch; a submodule's gitlink is staged, never committed. Limit: a
		 * fast-forward overwrites an ignored file the remote now tracks, as git itself does; that is not guarded.
		 */
		readonly update: (spec: MountSpec) => Effect.Effect<MountOutcome, MountGitError>;
	}
>()("okfit/MountPlumbing") {
	/** Bind to a const once; each call of a layer-returning function would build twice. */
	static readonly layer: Layer.Layer<MountPlumbing, never, Git | FileSystem.FileSystem | Path.Path> = Layer.effect(
		this,
		make,
	);
}
