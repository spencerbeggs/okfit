import { AtomicFile } from "@effected/files";
import { BranchRulesSummary, GitHubClient, GitHubError, Repo, RepoRef, Ruleset } from "@effected/github";
import { AppDirs } from "@effected/xdg";
import { Clock, Effect, FileSystem, Option, Path, Result, Schema } from "effect";
import type { SubmitPolicy } from "./policy.js";

/**
 * What a branch's GitHub rulesets mean for a submit.
 *
 * @public
 */
export type RulesSummary = BranchRulesSummary;

/**
 * One way the submit policy and the repository's rules disagree.
 *
 * @public
 */
export interface RulesMismatch {
	readonly code: "push-blocked" | "signing-required";
	readonly message: string;
}

/**
 * The outcome of reading a repository's branch rules: read and compared, or the reason they could not be read.
 *
 * @public
 */
export type RulesCheck =
	| { readonly _tag: "Checked"; readonly rules: RulesSummary; readonly mismatches: ReadonlyArray<RulesMismatch> }
	| { readonly _tag: "NotChecked"; readonly reason: "no-token" | "not-github" | "offline" | "no-permission" };

/**
 * Compare a submit policy with a branch's rules. Pure.
 *
 * @public
 */
export const checkRules = (policy: SubmitPolicy, rules: RulesSummary): ReadonlyArray<RulesMismatch> => {
	const mismatches: Array<RulesMismatch> = [];
	if (policy.flow === "push" && rules.directPushBlocked) {
		mismatches.push({
			code: "push-blocked",
			message: 'the branch rules refuse a direct push; set flow = "pull-request" in [contribute]',
		});
	}
	if (rules.signedCommits && !policy.sign) {
		mismatches.push({
			code: "signing-required",
			message: "the branch rules require signed commits; enable signing in [submit] or signed = true in [contribute]",
		});
	}
	return mismatches;
};

const CacheRecord = Schema.fromJsonString(
	Schema.Struct({
		repo: Schema.String,
		branch: Schema.String,
		fetchedAt: Schema.Number,
		rules: Schema.toCodecJson(BranchRulesSummary),
	}),
);

/**
 * The `owner` and `repo` of a normalised repository identity on github.com (`github.com/owner/name`); none for any
 * other host or shape.
 *
 * @internal
 */
export const githubRepoRef = (repo: string): Option.Option<RepoRef> => {
	const [host, owner, name, ...extra] = repo.split("/");
	return host === "github.com" &&
		owner !== undefined &&
		owner !== "" &&
		name !== undefined &&
		name !== "" &&
		extra.length === 0
		? Option.some(RepoRef.make({ owner, repo: name }))
		: Option.none();
};

const notChecked = (reason: "no-token" | "not-github" | "offline" | "no-permission"): RulesCheck => ({
	_tag: "NotChecked",
	reason,
});

const failureReason = (error: GitHubError): RulesCheck =>
	error.status === 401
		? notChecked("no-token")
		: GitHubError.hasKind("notFound", "unauthorized")(error)
			? notChecked("no-permission")
			: notChecked("offline");

/**
 * Read a branch's rules from GitHub, through a cache under the app's cache directory, and never fail: every
 * problem is a `NotChecked` with its reason. `repo` is a normalised identity (`github.com/owner/name`); any other
 * host is `not-github` and makes no call.
 *
 * @public
 */
export const readRules = Effect.fn("SubmitRules.read")(function* (
	repo: string,
	branch: string,
	options: {
		/** Default 3600. */
		readonly maxAgeSeconds?: number;
		/** Default 2000. */
		readonly timeoutMillis?: number;
		/** When given, `Checked.mismatches` is `checkRules(policy, rules)`; otherwise it is empty. */
		readonly policy?: SubmitPolicy;
	} = {},
) {
	const maxAgeSeconds = options.maxAgeSeconds ?? 3600;
	const timeoutMillis = options.timeoutMillis ?? 2000;
	const ref = githubRepoRef(repo);
	if (Option.isNone(ref)) return notChecked("not-github");
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const dirs = yield* AppDirs;
	const client = yield* GitHubClient;

	const file = yield* Effect.fromResult(AppDirs.segment(`${ref.value.owner}__${ref.value.repo}__${branch}`)).pipe(
		Effect.flatMap((segment) =>
			dirs.ensureCache.pipe(
				Effect.map((cache) => path.join(cache, "submit-rules")),
				Effect.tap((dir) => fs.makeDirectory(dir, { recursive: true })),
				Effect.map((dir) => path.join(dir, `${segment}.json`)),
			),
		),
		Effect.option,
	);

	const now = yield* Clock.currentTimeMillis;
	const cached = Option.isNone(file)
		? Option.none<BranchRulesSummary>()
		: yield* fs.readFileString(file.value).pipe(
				Effect.flatMap(Schema.decodeUnknownEffect(CacheRecord)),
				Effect.map((record) =>
					record.repo === repo &&
					record.branch === branch &&
					now - record.fetchedAt >= 0 &&
					now - record.fetchedAt < maxAgeSeconds * 1000
						? Option.some(record.rules)
						: Option.none<BranchRulesSummary>(),
				),
				Effect.catch(() => Effect.succeed(Option.none<BranchRulesSummary>())),
			);
	const checked = (rules: RulesSummary): RulesCheck => ({
		_tag: "Checked",
		rules,
		mismatches: options.policy === undefined ? [] : checkRules(options.policy, rules),
	});
	if (Option.isSome(cached)) return checked(cached.value);

	const fetched = yield* Effect.gen(function* () {
		const ruleset = yield* Ruleset;
		return BranchRulesSummary.fromRules(yield* ruleset.branchRules(branch));
	}).pipe(
		Effect.provide(Ruleset.layer),
		Effect.provideService(GitHubClient, client),
		Repo.provide(ref.value),
		Effect.timeoutOption(timeoutMillis),
		Effect.map((summary) => Result.fromOption(summary, () => notChecked("offline"))),
		Effect.catch((error: GitHubError) => Effect.succeed(Result.fail(failureReason(error)))),
	);
	if (Result.isFailure(fetched)) return fetched.failure;

	if (Option.isSome(file)) {
		yield* Schema.encodeEffect(CacheRecord)({ repo, branch, fetchedAt: now, rules: fetched.success }).pipe(
			Effect.flatMap((text) =>
				AtomicFile.write(file.value, text).pipe(
					Effect.provideService(FileSystem.FileSystem, fs),
					Effect.provideService(Path.Path, path),
				),
			),
			Effect.ignore,
		);
	}
	return checked(fetched.success);
});
