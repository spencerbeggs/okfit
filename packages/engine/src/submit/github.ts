import type { PullRequestWithMergeState } from "@effected/github";
import { GitHubClient, GitHubRepository, PullRequest, Repo } from "@effected/github";
import { Config, Context, Effect, Layer, Option, Redacted, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { SubmitRefusal } from "./policy.js";
import { githubRepoRef } from "./rules.js";

/**
 * One pull request and where it stands: `PullRequest.get` for open, closed or merged, and `PullRequest.mergeState` for
 * the review decision and the merge queue.
 *
 * @public
 */
export type PullRequestState = PullRequestWithMergeState;

/**
 * Where an in-flight pull request stands for a submit: gone (`merged`, `closed`), moving without a human (`queued`,
 * `awaiting-checks`), or waiting for a review (`awaiting-approval`).
 *
 * @public
 */
export type PullRequestStanding = "merged" | "closed" | "queued" | "awaiting-checks" | "awaiting-approval";

/**
 * Classify a pull request for the in-flight check. Pure.
 *
 * @remarks
 * A merge queue entry wins over the review decision: `AWAITING_CHECKS` is `awaiting-checks`, every other queue state
 * `queued`. Out of the queue, `awaiting-approval` needs `reviewDecision` `REVIEW_REQUIRED`; anything else (no review
 * required, approved, changes requested) is `awaiting-checks`, which holds the next submit.
 *
 * @public
 */
export const classify = (state: PullRequestState): PullRequestStanding => {
	if (state.pullRequest.merged) return "merged";
	if (state.pullRequest.state === "closed") return "closed";
	const queue = state.mergeState.mergeQueueEntry;
	if (Option.isSome(queue)) return queue.value.state === "AWAITING_CHECKS" ? "awaiting-checks" : "queued";
	return Option.getOrUndefined(state.mergeState.reviewDecision) === "REVIEW_REQUIRED"
		? "awaiting-approval"
		: "awaiting-checks";
};

const nonEmpty = (text: string): Option.Option<Redacted.Redacted<string>> => {
	const trimmed = text.trim();
	return trimmed === "" ? Option.none() : Option.some(Redacted.make(trimmed));
};

const fromEnv = (name: string) =>
	Config.option(Config.String(name)).pipe(
		Effect.map(Option.flatMap(nonEmpty)),
		Effect.orElseSucceed(() => Option.none<Redacted.Redacted<string>>()),
	);

/** `gh auth token`: its stdout when it exits 0, none when gh is missing, logged out or slow. */
const fromGh = Effect.gen(function* () {
	const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
	const handle = yield* spawner.spawn(
		ChildProcess.make("gh", ["auth", "token"], { stdin: "ignore", stderr: "ignore" }),
	);
	const [text, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode], {
		concurrency: "unbounded",
	});
	return code === 0 ? nonEmpty(text) : Option.none<Redacted.Redacted<string>>();
}).pipe(
	Effect.scoped,
	Effect.timeoutOption("10 seconds"),
	Effect.map(Option.flatten),
	Effect.orElseSucceed(() => Option.none<Redacted.Redacted<string>>()),
);

/**
 * The token a submit talks to GitHub with: `injected` (a GitHub App's, slice 5), else `GH_TOKEN`, else `GITHUB_TOKEN`
 * (both through the ambient `ConfigProvider`), else what `gh auth token` prints. An empty value counts as unset. None
 * at all is a {@link SubmitRefusal} `no-token` whose `checkout` is empty, for the caller to fill.
 *
 * @remarks
 * The token is only ever held as a `Redacted`; no message, error or log line carries its value.
 *
 * @public
 */
export const resolveToken = (
	injected: Option.Option<Redacted.Redacted<string>>,
): Effect.Effect<Redacted.Redacted<string>, SubmitRefusal, ChildProcessSpawner.ChildProcessSpawner> =>
	Effect.gen(function* () {
		for (const source of [
			Effect.succeed(Option.flatMap(injected, (token) => nonEmpty(Redacted.value(token)))),
			fromEnv("GH_TOKEN"),
			fromEnv("GITHUB_TOKEN"),
			fromGh,
		]) {
			const token = yield* source;
			if (Option.isSome(token)) return token.value;
		}
		return yield* new SubmitRefusal({
			checkout: "",
			code: "no-token",
			message:
				"no GitHub token: set GH_TOKEN or GITHUB_TOKEN, or sign in with `gh auth login`; the token is never printed",
		});
	});

/**
 * How a submit reaches GitHub: the client and pull request services for a token. The live layer authenticates
 * `GitHubClient` with the token; a test swaps the whole service for recorded or in-memory doubles.
 *
 * @public
 */
export class SubmitGitHub extends Context.Service<
	SubmitGitHub,
	{
		/** The client and pull request services for `token`. Build it once per run. */
		readonly connect: (token: Redacted.Redacted<string>) => Layer.Layer<GitHubClient | PullRequest>;
	}
>()("okfit/SubmitGitHub") {
	/** The live services over `GitHubClient.layerFromToken`. */
	static readonly layer: Layer.Layer<SubmitGitHub> = Layer.succeed(this)({
		connect: (token) => PullRequest.layer.pipe(Layer.provideMerge(GitHubClient.layerFromToken({ token }))),
	});
}

/**
 * Whether GitHub says the repository `repo` (a normalised identity, `github.com/owner/name`) is public.
 * Fails closed: another host, a private or internal repository, an answer that is not plainly public (a body that is
 * not an object included), a failed call and no answer within `timeoutMillis` (default 2000) are all `false`.
 *
 * @internal
 */
export const isPublicRepository = (repo: string, timeoutMillis = 2000): Effect.Effect<boolean, never, GitHubClient> =>
	Option.match(githubRepoRef(repo), {
		onNone: () => Effect.succeed(false),
		onSome: (ref) =>
			Effect.gen(function* () {
				// The payload is GitHub's raw answer, never decoded: anything but an object that says public is not public.
				const settings: unknown = yield* (yield* GitHubRepository).settings;
				if (typeof settings !== "object" || settings === null) return false;
				const { private: hidden, visibility } = settings as {
					readonly private?: unknown;
					readonly visibility?: unknown;
				};
				return hidden === false && (visibility === undefined || visibility === "public");
			}).pipe(
				Effect.provide(GitHubRepository.layer),
				Repo.provide(ref),
				Effect.timeoutOption(timeoutMillis),
				Effect.map(Option.getOrElse(() => false)),
				Effect.orElseSucceed(() => false),
			),
	});
