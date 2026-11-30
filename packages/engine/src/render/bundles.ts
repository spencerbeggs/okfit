import { Option, Schema } from "effect";
import type { CheckoutGit, CheckoutReport } from "../mounts/run.js";
import { ENGINE_VERSION } from "../version.js";
import type { Distribution } from "./distribution.js";
import { DistributionField } from "./distribution.js";

/** What git reports about one present checkout; keys that are absent or empty are omitted. @public */
export const BundlesCheckoutGit = Schema.Struct({
	head: Schema.String,
	/** Absent when HEAD is detached. */
	branch: Schema.optionalKey(Schema.String),
	following: Schema.String,
	ahead: Schema.Number,
	behind: Schema.Number,
	dirty: Schema.Boolean,
	/** `false`: `ahead` and `behind` are 0 because nothing was compared, not because the checkout is current. */
	fetched: Schema.Boolean,
	/** A submodule's recorded commit and whether HEAD moved off it. */
	pin: Schema.optionalKey(Schema.Struct({ commit: Schema.String, moved: Schema.Boolean })),
	/** The remote the checkout is wired to when it is not the declared one. */
	url_mismatch: Schema.optionalKey(Schema.String),
	/** The checkout has no `origin` remote at all. */
	no_origin: Schema.optionalKey(Schema.Literal(true)),
	/** Gitlinks of the mounted repository's own submodules (never initialised or recursed into), relative to the checkout. */
	nested_submodules: Schema.optionalKey(Schema.Array(Schema.String)),
	/** The paths that make the checkout dirty (the plumbing's own list; it may be capped). */
	dirty_paths: Schema.optionalKey(Schema.Array(Schema.String)),
	/** Why the followed branch could not be compared (for example its remote branch is missing). */
	follow_problem: Schema.optionalKey(Schema.String),
	/** The operation in progress (`merge`, `rebase`, ...). */
	operation: Schema.optionalKey(Schema.String),
	/** Keys of the checkout's own git config okfit cannot vouch for (names only). */
	local_config: Schema.optionalKey(Schema.Array(Schema.String)),
});
/** @public */
export type BundlesCheckoutGit = typeof BundlesCheckoutGit.Type;

/** One checkout of the `bundles` envelope. @public */
export const BundlesCheckout = Schema.Struct({
	name: Schema.String,
	repo: Schema.String,
	/** Project-relative with `/` when inside the project root, else absolute. */
	path: Schema.String,
	kind: Schema.Literals(["submodule", "clone", "path"]),
	managed: Schema.Boolean,
	access: Schema.Literals(["read", "read-write"]),
	declared_in: Schema.Literals(["project", "local"]),
	state: Schema.Literals(["missing", "present", "unmanaged-directory", "invalid", "unavailable"]),
	action: Schema.optionalKey(
		Schema.Literals([
			"added",
			"initialized",
			"cloned",
			"fast-forwarded",
			"pinned",
			"unchanged",
			"skipped",
			"unavailable",
		]),
	),
	reason: Schema.optionalKey(
		Schema.Literals([
			"dirty",
			"ahead",
			"diverged",
			"other-branch",
			"detached",
			"url-mismatch",
			"not-a-repository",
			"in-progress",
			"ignored-files",
			"local-config",
			"unborn",
			"no-followed-branch",
			"leftover-module",
			"unmanaged",
			"invalid",
			"config",
		]),
	),
	detail: Schema.optionalKey(Schema.String),
	error: Schema.optionalKey(Schema.String),
	git: Schema.optionalKey(BundlesCheckoutGit),
	bundles: Schema.Array(
		Schema.Struct({ name: Schema.String, state: Schema.Literals(["present", "not-mounted", "invalid"]) }),
	),
	/** Where the checkout really is when a consumer link moved it off `path`: project-relative with `/` when inside, else absolute. */
	resolved_path: Schema.optionalKey(Schema.String),
	/** A `missing` submodule checkout whose module directory is still there (a leftover git refuses to initialise over). */
	leftover_module: Schema.optionalKey(Schema.String),
	purpose: Schema.optionalKey(Schema.String),
	/** The checkout declares a `url` to fetch from; the URL itself is never printed, it may carry credentials. */
	url_set: Schema.optionalKey(Schema.Literal(true)),
});
/** @public */
export type BundlesCheckout = typeof BundlesCheckout.Type;

/**
 * `okfit bundles`, `bundles mount` and `bundles update`'s envelope, schema 1, snake_case. `exit_code` is 1 when any
 * checkout has an `error` (a git failure) or the caller named checkouts and a named one is `invalid` (slice 1, or a
 * `config` row); else 0. An `unavailable` or skipped checkout is 0, and so is an invalid row of a run over everything.
 *
 * @public
 */
export const BundlesEnvelope = Schema.Struct({
	schema: Schema.Literal(1),
	okfit_version: Schema.String,
	engine_version: Schema.String,
	distribution: DistributionField,
	command: Schema.Literals(["bundles", "bundles mount", "bundles update"]),
	project_root: Schema.String,
	checkouts: Schema.Array(BundlesCheckout),
	exit_code: Schema.Literals([0, 1]),
});
/** @public */
export type BundlesEnvelope = typeof BundlesEnvelope.Type;

const gitOf = (git: CheckoutGit): BundlesCheckoutGit => ({
	head: git.head,
	...(Option.isSome(git.branch) ? { branch: git.branch.value } : {}),
	following: git.following,
	ahead: git.ahead,
	behind: git.behind,
	dirty: git.dirty,
	fetched: git.fetched,
	...(Option.isSome(git.pin) ? { pin: { commit: git.pin.value.commit, moved: git.pin.value.moved } } : {}),
	...(Option.isSome(git.urlMismatch) && git.urlMismatch.value !== "" ? { url_mismatch: git.urlMismatch.value } : {}),
	// The plumbing says "no origin" as `Some("")`.
	...(Option.isSome(git.urlMismatch) && git.urlMismatch.value === "" ? { no_origin: true as const } : {}),
	...(git.nestedSubmodules !== undefined && git.nestedSubmodules.length > 0
		? { nested_submodules: [...git.nestedSubmodules] }
		: {}),
	...(git.followProblem === undefined ? {} : { follow_problem: git.followProblem }),
	...(git.dirtyPaths !== undefined && git.dirtyPaths.length > 0 ? { dirty_paths: [...git.dirtyPaths] } : {}),
	...(Option.isSome(git.operation) ? { operation: git.operation.value } : {}),
	...(git.localConfig.length > 0 ? { local_config: [...git.localConfig] } : {}),
});

/**
 * Builds the envelope from the reports of `inspectCheckouts`, `mountCheckouts` or `updateCheckouts`. `projectRoot` is the
 * absolute project root.
 *
 * @public
 */
export const bundlesEnvelope = (input: {
	readonly okfitVersion: string;
	readonly command: BundlesEnvelope["command"];
	readonly projectRoot: string;
	readonly checkouts: ReadonlyArray<CheckoutReport>;
	/** The caller named checkouts (`names` was not empty): an `invalid` row among them then makes `exit_code` 1. */
	readonly named?: boolean;
	readonly distribution?: Distribution;
}): BundlesEnvelope => ({
	schema: 1,
	okfit_version: input.okfitVersion,
	engine_version: ENGINE_VERSION,
	distribution: input.distribution ?? null,
	command: input.command,
	project_root: input.projectRoot,
	checkouts: input.checkouts.map((report) => ({
		name: report.name,
		repo: report.repo,
		path: report.path,
		kind: report.kind,
		managed: report.managed,
		access: report.access,
		declared_in: report.declaredIn,
		state: report.state,
		...(Option.isSome(report.action) ? { action: report.action.value } : {}),
		...(Option.isSome(report.reason) ? { reason: report.reason.value } : {}),
		...(Option.isSome(report.detail) ? { detail: report.detail.value } : {}),
		...(Option.isSome(report.error) ? { error: report.error.value } : {}),
		...(Option.isSome(report.git) ? { git: gitOf(report.git.value) } : {}),
		bundles: report.bundles.map(({ name, state }) => ({ name, state })),
		...(Option.isSome(report.purpose) ? { purpose: report.purpose.value } : {}),
		...(report.urlSet ? { url_set: true as const } : {}),
		...(Option.isSome(report.resolvedPath) ? { resolved_path: report.resolvedPath.value } : {}),
		...(Option.isSome(report.leftoverModule) ? { leftover_module: report.leftoverModule.value } : {}),
	})),
	exit_code: input.checkouts.some(
		(report) => Option.isSome(report.error) || (input.named === true && report.state === "invalid"),
	)
		? 1
		: 0,
});
