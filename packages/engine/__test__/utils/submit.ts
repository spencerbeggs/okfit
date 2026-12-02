import type { PullRequestShape, PullRequestWithMergeState } from "@effected/github";
import { GitHubError, MergeQueueEntry, PullRequest, PullRequestInfo, PullRequestMergeState } from "@effected/github";
import { DateTime, Effect, Layer, Option, Sink, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";

/**
 * A `ChildProcessSpawner` whose every command prints `stdout` and exits `code`, or fails to start when `missing`.
 * `commands` records each argv.
 */
export const fakeSpawner = (answer: { readonly stdout: string; readonly code: number } | "missing") => {
	const commands: Array<ReadonlyArray<string>> = [];
	const spawner = ChildProcessSpawner.make((command) =>
		Effect.suspend(() => {
			if (command._tag === "StandardCommand") commands.push([command.command, ...command.args.map(String)]);
			if (answer === "missing") return Effect.die("missing gh is modelled as a spawn defect only in this double");
			const bytes = new TextEncoder().encode(answer.stdout);
			return Effect.succeed(
				ChildProcessSpawner.makeHandle({
					pid: ChildProcessSpawner.ProcessId(1),
					exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(answer.code)),
					isRunning: Effect.succeed(false),
					kill: () => Effect.void,
					stdin: Sink.drain,
					stdout: Stream.make(bytes),
					stderr: Stream.empty,
					all: Stream.make(bytes),
					getInputFd: () => Sink.drain,
					getOutputFd: () => Stream.empty,
					unref: Effect.succeed(Effect.void),
				}),
			);
		}),
	);
	return { commands, layer: Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(spawner) };
};

/** A pull request as GitHub would project it. */
export const pullRequest = (over: Partial<ConstructorParameters<typeof PullRequestInfo>[0]> = {}): PullRequestInfo =>
	PullRequestInfo.make({
		number: 1,
		nodeId: "PR_1",
		url: "https://github.com/o/kb/pull/1",
		title: "t",
		state: "open",
		head: "okf/x",
		headSha: "0".repeat(40),
		base: "main",
		baseSha: "0".repeat(40),
		draft: false,
		merged: false,
		mergedAt: Option.none(),
		...over,
	});

/** Where a pull request stands, as `PullRequest.mergeState` would answer. */
export const mergeState = (
	number: number,
	over: {
		readonly review?: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED";
		readonly queue?: "AWAITING_CHECKS" | "LOCKED" | "MERGEABLE" | "QUEUED" | "UNMERGEABLE";
	} = {},
): PullRequestMergeState =>
	PullRequestMergeState.make({
		number,
		reviewDecision: Option.fromNullishOr(over.review),
		mergeStateStatus: "BLOCKED",
		autoMergeRequest: Option.none(),
		mergeQueueEntry:
			over.queue === undefined
				? Option.none()
				: Option.some(MergeQueueEntry.make({ state: over.queue, position: 0, enqueuedAt: DateTime.makeUnsafe(0) })),
	});

/** One pull request a {@link fakePulls} double holds, and where it stands. */
export interface FakePull {
	info: PullRequestInfo;
	standing: {
		readonly review?: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED";
		readonly queue?: "AWAITING_CHECKS" | "LOCKED" | "MERGEABLE" | "QUEUED" | "UNMERGEABLE";
	};
}

/**
 * An in-memory `PullRequest` over a mutable table: `upsert` opens or updates by head, `get`, `mergeState` and
 * `listMergeStates` read it, `setAutoMerge` records. `calls` lists every member called; `failUpsert` makes the next
 * upserts fail typed; `onUpsert` runs inside each upsert (an agent writing while the submit waits on GitHub). Every other member dies, naming itself.
 */
export const fakePulls = () => {
	const pulls = new Map<number, FakePull>();
	const calls: Array<string> = [];
	const autoMerge: Array<{ readonly number: number; readonly method: string }> = [];
	const control: { failUpsert: number; next: number; onUpsert: Effect.Effect<void> | undefined } = {
		failUpsert: 0,
		next: 1,
		onUpsert: undefined,
	};
	const record = (name: string) => Effect.sync(() => calls.push(name));
	const missing = (number: number) => Effect.die(`no pull request #${number} in the fake`);
	const shape: Partial<PullRequestShape> = {
		upsert: (input) =>
			Effect.gen(function* () {
				yield* record("upsert");
				if (control.onUpsert !== undefined) yield* control.onUpsert;
				if (control.failUpsert > 0) {
					control.failUpsert--;
					return yield* Effect.fail(GitHubError.rejected("PullRequest.upsert", 502, "simulated upsert failure"));
				}
				for (const pull of pulls.values()) {
					if (pull.info.head === input.head && pull.info.state === "open") {
						pull.info = PullRequestInfo.make({ ...pull.info, title: input.title });
						return { pullRequest: pull.info, created: false };
					}
				}
				const number = control.next++;
				const info = pullRequest({
					number,
					nodeId: `PR_${number}`,
					url: `https://github.com/o/kb/pull/${number}`,
					title: input.title,
					head: input.head,
					base: input.base,
					...(input.body === undefined ? {} : { body: input.body }),
				});
				pulls.set(number, { info, standing: {} });
				return { pullRequest: info, created: true };
			}),
		setAutoMerge: (pr, method) =>
			record("setAutoMerge").pipe(Effect.andThen(Effect.sync(() => autoMerge.push({ number: pr.number, method })))),
		get: (number) =>
			record("get").pipe(
				Effect.andThen(
					Effect.suspend(() => {
						const pull = pulls.get(number);
						return pull === undefined ? missing(number) : Effect.succeed(pull.info);
					}),
				),
			),
		mergeState: (number) =>
			record("mergeState").pipe(
				Effect.andThen(
					Effect.suspend(() => {
						const pull = pulls.get(number);
						return pull === undefined ? missing(number) : Effect.succeed(mergeState(number, pull.standing));
					}),
				),
			),
		listMergeStates: (options) =>
			record("listMergeStates").pipe(
				Effect.andThen(
					Effect.sync(() =>
						[...pulls.values()]
							.filter((pull) => pull.info.head === options.head && pull.info.state === "open")
							.map(
								(pull): PullRequestWithMergeState => ({
									pullRequest: pull.info,
									mergeState: mergeState(pull.info.number, pull.standing),
								}),
							),
					),
				),
			),
	};
	return { pulls, calls, autoMerge, control, layer: PullRequest.layerTest(shape) };
};

/**
 * The ambient `ChildProcessSpawner` with `gh` answered by `answer` (see {@link fakeSpawner}) and every other command run
 * for real, so git still works while no test asks the machine's own `gh` for a token.
 */
export const withFakeGh = (answer: { readonly stdout: string; readonly code: number } | "missing") =>
	Layer.effect(
		ChildProcessSpawner.ChildProcessSpawner,
		Effect.gen(function* () {
			const real = yield* ChildProcessSpawner.ChildProcessSpawner;
			const fake = yield* Effect.service(ChildProcessSpawner.ChildProcessSpawner).pipe(
				Effect.provide(fakeSpawner(answer).layer),
			);
			return ChildProcessSpawner.make((command) =>
				command._tag === "StandardCommand" && command.command === "gh" ? fake.spawn(command) : real.spawn(command),
			);
		}),
	);
