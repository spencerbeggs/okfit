import { Git, GitRemote } from "@effected/git";
import { PosixPath } from "@effected/walker";
import type { Access } from "@okfit/core";
import { Effect, FileSystem, Option, Path, Runtime, Schema } from "effect";
import type { BundleSet, BundleState, CheckoutEntry } from "../config/set.js";
import { BundleSetConfigError } from "../config/set.js";
import { withinRoot } from "../validate/repository.js";
import type { MountAction, MountGitError, MountOutcome, MountSkipReason, MountSpec, MountState } from "./plumbing.js";
import { MountPlumbing } from "./plumbing.js";

/**
 * `names` named a checkout the set does not declare.
 *
 * @public
 */
export class UnknownCheckoutError extends Schema.TaggedError<UnknownCheckoutError>()("UnknownCheckoutError", {
	name: Schema.String,
	declared: Schema.Array(Schema.String),
}) {
	/** A refused request: the caller named a checkout the set does not hold (exit 64). */
	override readonly [Runtime.errorExitCode] = 64;
	override get message(): string {
		return `unknown checkout "${this.name}"; declared: ${this.declared.length === 0 ? "none" : this.declared.join(", ")}`;
	}
}

/**
 * What git says about a present checkout: the plumbing's own `Repository` state, carried through whole.
 *
 * @public
 */
export type CheckoutGit = Extract<MountState, { readonly _tag: "Repository" }>;

/**
 * Where a checkout stands in a report.
 *
 * - `missing`: nothing there (or an empty directory, or a submodule registered and not initialised).
 * - `present`: the top of a work tree of its own; {@link CheckoutReport.git} says what git reports.
 * - `unmanaged-directory`: a directory that is not a work tree of its own (okfit makes nothing of it).
 * - `invalid`: slice 1 refused the path (it goes through a link stored in another checkout that leaves it); no git ran.
 * - `unavailable`: a `mount` or `update` was refused by the remote. What is on disk afterwards is told by `git` (`Some`
 *   when a repository is there, `None` when nothing was made) and `action` is `unavailable` too.
 *
 * @public
 */
export type CheckoutReportState = "missing" | "present" | "unmanaged-directory" | "invalid" | "unavailable";

/**
 * One declared checkout as a front end renders it.
 *
 * @public
 */
export interface CheckoutReport {
	readonly name: string;
	/** The repository, normalised. */
	readonly repo: string;
	/** Project-relative with `/` separators when inside the project root, else the absolute path. */
	readonly path: string;
	readonly kind: "submodule" | "clone" | "path";
	readonly managed: boolean;
	readonly access: Access;
	readonly declaredIn: "project" | "local";
	readonly state: CheckoutReportState;
	/** Whole plumbing state of a present checkout; `None` otherwise. */
	readonly git: Option.Option<CheckoutGit>;
	/**
	 * The bundles the set says this checkout contributes, with their state in the set passed in. Never re-resolved: after
	 * a `mount` or `update` the set is stale, and the front end resolves again.
	 */
	readonly bundles: ReadonlyArray<{ readonly name: string; readonly state: BundleState }>;
	/** `None` for the list. */
	readonly action: Option.Option<MountAction>;
	readonly reason: Option.Option<MountSkipReason | "unmanaged" | "invalid">;
	readonly detail: Option.Option<string>;
	/** A git failure on this checkout (message only, credentials already redacted); the other checkouts still ran. */
	readonly error: Option.Option<string>;
	readonly purpose: Option.Option<string>;
	/** The checkout declares a `url`; the value is never reported (it may carry credentials). */
	readonly urlSet: boolean;
}

/**
 * The remote URL git clones a checkout from, decided by the repository as the consumer wrote it.
 *
 * @remarks
 * `owner/name` is GitHub (`https://github.com/owner/name.git`), a scheme-less `host/owner/name` is
 * `https://host/owner/name.git`, and anything the kit's `GitRemote.parse` reads as a URL, an scp address or a transport
 * is used as written. A path form that is absolute, or starts with `./`, `../` or `~`, is a local repository: used as
 * written when absolute, else resolved by `resolveLocal` (the caller's base: the project root, since a checkout entry
 * does not carry the directory of the config file that declared it).
 *
 * @public
 */
export const mountUrl = (repo: string, resolveLocal: (relative: string) => string = (relative) => relative): string => {
	const text = repo.trim();
	const parsed = GitRemote.parse(text);
	if (Option.isNone(parsed)) return text;
	const form = parsed.value;
	if (form._tag !== "GitRemotePath") return text;
	const written = form.path;
	if (written.startsWith("/")) return written;
	if (written === "." || written === ".." || /^(\.{1,2}\/|~)/.test(written)) return resolveLocal(written);
	const bare = written.replace(/\/+$/, "").replace(/\.git$/, "");
	return bare.split("/").length >= 3 ? `https://${bare}.git` : `https://github.com/${bare}.git`;
};

/**
 * Where a checkout is fetched from: the `url` key as written (a relative local path resolved against the project root;
 * every other form untouched), else the URL derived from the repository as written.
 */
const fetchUrl = (entry: CheckoutEntry, resolveLocal: (relative: string) => string): string =>
	Option.match(entry.url, {
		onNone: () => mountUrl(entry.repoRaw, resolveLocal),
		onSome: (url) => {
			const parsed = GitRemote.parse(url.trim());
			return Option.isSome(parsed) && parsed.value._tag === "GitRemotePath" && !parsed.value.path.startsWith("/")
				? resolveLocal(parsed.value.path)
				: url.trim();
		},
	});

const stateOf = (
	state: MountState,
): { readonly state: CheckoutReportState; readonly git: Option.Option<CheckoutGit> } =>
	state._tag === "Repository"
		? { state: "present", git: Option.some(state) }
		: { state: state._tag === "Missing" ? "missing" : "unmanaged-directory", git: Option.none() };

/** The repository that owns `.gitmodules` and `.git/info/exclude` for a top-level checkout. */
interface Project {
	/** The project root's real path. */
	readonly real: string;
	/** The work tree the plumbing runs a checkout's superproject operations in; `real` when the project is no repository. */
	readonly superproject: string;
	readonly repository: boolean;
}

type Mode =
	| { readonly _tag: "list"; readonly fetch: boolean }
	| { readonly _tag: "mount" }
	| { readonly _tag: "update" };

/** What a local config file may not write on a submodule checkout. */
const SUBMODULE_FIXED_KEYS = ["kind", "path", "repo", "url", "branch"] as const;

const refuse = (reason: string, entry: CheckoutEntry): BundleSetConfigError =>
	new BundleSetConfigError({ reason, declarations: [`[checkouts.${entry.name}] (${entry.declaredIn} config)`] });

const run = (set: BundleSet, names: ReadonlyArray<string>, mode: Mode) =>
	Effect.gen(function* () {
		const plumbing = yield* MountPlumbing;
		const git = yield* Git;
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;

		// Selection: declaration order, a name given twice once, an unknown name refuses before anything runs.
		const declared = set.checkouts.map((entry) => entry.name);
		for (const name of names) {
			if (!declared.includes(name)) return yield* new UnknownCheckoutError({ name, declared });
		}
		const wanted = new Set(names);
		const selected = names.length === 0 ? set.checkouts : set.checkouts.filter((entry) => wanted.has(entry.name));

		// The project root and its git work tree, asked once and only when some checkout will be handed to the plumbing.
		const usable = selected.filter((entry) => entry.state !== "invalid");
		const project: Option.Option<Project> =
			usable.length === 0
				? Option.none()
				: Option.some(
						yield* Effect.gen(function* () {
							const real = yield* fs.realPath(set.projectRoot).pipe(Effect.orElseSucceed(() => set.projectRoot));
							// A failure to ask git reads as "not a repository": a submodule is then refused with that reason.
							const identity = yield* git.treeIdentity(real).pipe(Effect.orElseSucceed(() => Option.none()));
							return Option.isSome(identity)
								? ({ real, superproject: identity.value.toplevel, repository: true } as const)
								: ({ real, superproject: real, repository: false } as const);
						}),
					);

		// Config errors, all before the first plumbing call. Only the SELECTION is judged: a misconfigured checkout the
		// caller did not name does not block the one they did.
		const localFile = set.sources.find((source) => source.tier === "local")?.path ?? "the local config";
		const isGitSegment = (target: string) => target.split(/[\\/]+/).some((segment) => segment.toLowerCase() === ".git");
		const problemOf = (entry: CheckoutEntry): BundleSetConfigError | undefined => {
			if (!entry.managed) return undefined;
			if (entry.declaredIn === "local" && entry.kind === "submodule") {
				return refuse(
					`checkout "${entry.name}" is declared in the local config with kind = "submodule"; a submodule changes committed files (.gitmodules and the gitlink), so declare it with kind = "clone" there`,
					entry,
				);
			}
			// The git-ignored local file may not change committed files: on a submodule it may not move or retarget it.
			if (entry.kind === "submodule") {
				const written = SUBMODULE_FIXED_KEYS.find((key) => entry.localKeys?.includes(key));
				if (written !== undefined) {
					return refuse(
						`the local config (${localFile}) sets "${written}" on submodule checkout "${entry.name}"; a submodule changes committed files (.gitmodules and the gitlink), so only access, bundles, purpose, layout and start_here may be set there; put "${written}" in the project config or declare a clone`,
						entry,
					);
				}
			}
			if (entry.state === "invalid" || Option.isNone(project)) return undefined;
			const root = project.value;
			const real = entry.real ?? entry.path;
			// Case-insensitive, any segment, written form or real path: a case-folding filesystem reads `.GIT` as `.git`.
			if (isGitSegment(entry.path) || isGitSegment(real)) {
				return refuse(`checkout "${entry.name}" is inside a .git directory (${entry.path})`, entry);
			}
			// A managed checkout may not sit inside another declared checkout (managed or not): by real path.
			const holder = set.checkouts.find(
				(other) =>
					other.name !== entry.name &&
					other.state !== "invalid" &&
					other.real !== undefined &&
					withinRoot(other.real, real, path),
			);
			if (holder !== undefined) {
				return new BundleSetConfigError({
					reason: `checkout "${entry.name}" lies inside checkout "${holder.name}", which is another repository; move one of them`,
					declarations: [
						`[checkouts.${entry.name}] (${entry.declaredIn} config)`,
						`[checkouts.${holder.name}] (${holder.declaredIn} config)`,
					],
				});
			}
			if (entry.kind === "clone") {
				return withinRoot(real, root.real, path)
					? refuse(`checkout "${entry.name}" may not be the project root or contain it`, entry)
					: undefined;
			}
			if (!root.repository) {
				return refuse(
					`checkout "${entry.name}" has kind = "submodule" but the project root ${set.projectRoot} is not inside a git work tree, so there is no repository to hold the submodule; use kind = "clone"`,
					entry,
				);
			}
			if (!withinRoot(set.projectRoot, entry.path, path) || !withinRoot(root.real, real, path) || real === root.real) {
				return refuse(
					`checkout "${entry.name}" has kind = "submodule" but its path is outside the project root (${set.projectRoot}), or leaves it through a link; a submodule belongs to the project's own repository, so move it inside or use kind = "clone"`,
					entry,
				);
			}
			return undefined;
		};
		for (const entry of selected) {
			const problem = problemOf(entry);
			if (problem !== undefined) return yield* problem;
		}

		const displayPath = (target: string): string => {
			const relative = PosixPath.relative(set.projectRoot, target);
			return relative === ".." || relative.startsWith("../") || relative.startsWith("/") ? target : relative;
		};
		const bundlesOf = (entry: CheckoutEntry) =>
			set.bundles
				.filter((bundle) => Option.exists(bundle.checkout, (name) => name === entry.name))
				.map((bundle) => ({ name: bundle.name, state: bundle.state }));
		const report = (
			entry: CheckoutEntry,
			fields: Partial<Pick<CheckoutReport, "state" | "git" | "action" | "reason" | "detail" | "error">>,
		): CheckoutReport => ({
			name: entry.name,
			repo: entry.repo,
			path: displayPath(entry.path),
			kind: entry.kind,
			managed: entry.managed,
			access: entry.access,
			declaredIn: entry.declaredIn,
			state: entry.state === "not-mounted" ? "missing" : "present",
			git: Option.none(),
			bundles: bundlesOf(entry),
			action: Option.none(),
			reason: Option.none(),
			detail: Option.none(),
			error: Option.none(),
			purpose: entry.purpose,
			urlSet: Option.isSome(entry.url),
			...fields,
		});

		const specOf = (entry: CheckoutEntry, root: Project): MountSpec => ({
			name: entry.name,
			url: fetchUrl(entry, (relative) => path.resolve(set.projectRoot, relative)),
			// The path the resolver placed: the plumbing trusts it and never follows a link again.
			path: entry.real ?? entry.path,
			// An unmanaged checkout is only ever inspected: the clone reads touch the least of the superproject.
			kind: entry.kind === "submodule" ? "submodule" : "clone",
			superproject: root.superproject,
			sparse: entry.managed ? entry.bundles : Option.none(),
			branch: entry.branch,
		});

		const one = (entry: CheckoutEntry): Effect.Effect<CheckoutReport> => {
			if (entry.state === "invalid" || Option.isNone(project)) {
				return Effect.succeed(report(entry, { state: "invalid", reason: Option.some("invalid") }));
			}
			const spec = specOf(entry, project.value);
			const inspected = (fetch: boolean): Effect.Effect<CheckoutReport, MountGitError> =>
				entry.state === "not-mounted"
					? Effect.succeed(report(entry, { state: "missing" }))
					: Effect.map(plumbing.inspect(spec, { fetch }), (found) => report(entry, stateOf(found)));
			const attempt: Effect.Effect<CheckoutReport, MountGitError> = (() => {
				if (mode._tag === "list") return inspected(entry.managed && mode.fetch);
				if (!entry.managed) {
					return Effect.map(inspected(false), (found) => ({ ...found, reason: Option.some("unmanaged" as const) }));
				}
				const call = mode._tag === "mount" ? plumbing.mount(spec) : plumbing.update(spec);
				return Effect.map(call, (outcome: MountOutcome) =>
					report(entry, {
						...stateOf(outcome.state),
						...(outcome.action === "unavailable" ? { state: "unavailable" as const } : {}),
						action: Option.some(outcome.action),
						reason: outcome.reason,
						detail: outcome.detail,
					}),
				);
			})();
			return attempt.pipe(
				// One checkout's git failure is its own entry; the others still run.
				Effect.catchTag("MountGitError", (error) =>
					Effect.succeed(report(entry, { error: Option.some(error.message) })),
				),
			);
		};

		// Sequential on purpose: two submodule operations in one superproject contend for `.git/index.lock`.
		return yield* Effect.forEach(selected, one, { concurrency: 1 });
	});

/**
 * Where each selected checkout stands, with no network command unless `fetch` is set (and then only for a managed one).
 * `names` empty is every checkout; the result is in declaration order.
 *
 * @remarks
 * A checkout whose slice 1 state is `invalid` is never handed to the plumbing. An unmanaged one (`kind = "path"`, or
 * no kind) is read through the plumbing's untrusted read mode (read-only, and protected from the directory's own git
 * config) and never fetched, even under `fetch`; one that is not mounted reports `missing` with no call. A checkout
 * whose declaration cannot be managed here fails {@link BundleSetConfigError} before any call. One checkout's git
 * failure lands in its own report (`error`), never as a failure of the whole.
 *
 * @public
 */
export const inspectCheckouts = Effect.fn("Checkouts.inspect")(function* (
	set: BundleSet,
	options: { readonly fetch: boolean; readonly names: ReadonlyArray<string> },
) {
	return yield* run(set, options.names, { _tag: "list", fetch: options.fetch });
});

/**
 * Puts each selected managed checkout in place: clones or adds what is missing, and leaves what is there alone.
 *
 * @remarks
 * **Access.** `access = "read"` does not stop a mount or an update: fetching a read-only reference checkout and
 * fast-forwarding it is how it stays current. `read` forbids okfit and agents from EDITING content there (slice 1's
 * writers, slice 3's enforcement).
 *
 * **Boundary.** A checkout whose state is `invalid` gets no plumbing call of any kind (reports `invalid`). The plumbing
 * is handed the real path slice 1's resolver placed (`CheckoutEntry.real`), so it never follows a link again. A
 * managed checkout may not have a `.git` segment (any case, written or real path), and may not sit inside another
 * declared checkout, managed or not (compared by real path). A `kind = "submodule"` must lie inside the project root
 * (lexically and by real path) and the project must be inside a git work tree. A `kind = "clone"` may be outside the
 * project (the consumer's own links are followed) but may not be or contain the project root.
 *
 * **The local file.** `okfit.local.toml` is git-ignored, so it may not change committed files: a checkout declared
 * there with `kind = "submodule"` is refused, and on a checkout whose effective kind is `submodule` the local file may
 * set only `access`, `bundles`, `purpose`, `layout` and `start_here` (never `kind`, `path`, `repo`, `url` or `branch`).
 * It may take over a path or clone checkout as a clone, and move a clone. Each failure is a {@link BundleSetConfigError}
 * naming the key and the checkout, raised before any call and only for checkouts in the selection.
 *
 * **Superproject.** Every checkout is given the project's own git work tree as `superproject` (the work tree
 * containing the project root; the project root itself when it is no repository, where a clone works and no exclude is
 * written).
 *
 * **Staleness.** The `set` passed in is not re-resolved: `bundles[].state` in the reports is what it said before the
 * write, and the front end resolves again. Checkouts run one after another (two submodule operations in one
 * superproject contend for `.git/index.lock`), and a failure on one is its `error`, not the end of the run.
 * An unmanaged checkout reports `reason: "unmanaged"` and no action.
 *
 * @public
 */
export const mountCheckouts = Effect.fn("Checkouts.mount")(function* (
	set: BundleSet,
	options: { readonly names: ReadonlyArray<string> },
) {
	return yield* run(set, options.names, { _tag: "mount" });
});

/**
 * Fast-forwards each selected managed checkout; same boundary, access, staleness and failure rules as
 * {@link mountCheckouts}. A submodule's gitlink is staged, never committed.
 *
 * @public
 */
export const updateCheckouts = Effect.fn("Checkouts.update")(function* (
	set: BundleSet,
	options: { readonly names: ReadonlyArray<string> },
) {
	return yield* run(set, options.names, { _tag: "update" });
});
