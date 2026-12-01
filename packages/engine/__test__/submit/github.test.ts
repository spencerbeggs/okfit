// The GitHub half of a submit: where an in-flight pull request stands, and which token the submit uses. The token
// order is injected, GH_TOKEN, GITHUB_TOKEN, then `gh auth token`; the env doubles are ConfigProviders and gh is a
// fake spawner, so nothing reads the real environment or runs the real gh.
import { assert, describe, it } from "@effect/vitest";
import { ConfigProvider, Effect, Option, Redacted } from "effect";
import type { PullRequestState } from "../../src/submit/index.js";
import { classify, resolveToken } from "../../src/submit/index.js";
import { fakeSpawner, mergeState, pullRequest } from "../utils/submit.js";

const state = (
	over: Parameters<typeof pullRequest>[0],
	standing: Parameters<typeof mergeState>[1] = {},
): PullRequestState => ({ pullRequest: pullRequest(over), mergeState: mergeState(1, standing) });

describe("classify", () => {
	it("a merged pull request is merged, whatever its queue says", () => {
		assert.strictEqual(classify(state({ state: "closed", merged: true }, { queue: "QUEUED" })), "merged");
	});

	it("a closed, unmerged pull request is closed", () => {
		assert.strictEqual(classify(state({ state: "closed" }, { review: "REVIEW_REQUIRED" })), "closed");
	});

	it("a queue entry awaiting checks is awaiting-checks", () => {
		assert.strictEqual(classify(state({}, { queue: "AWAITING_CHECKS" })), "awaiting-checks");
	});

	it("every other queue state is queued, even when a review is still required", () => {
		for (const queue of ["QUEUED", "LOCKED", "MERGEABLE", "UNMERGEABLE"] as const) {
			assert.strictEqual(classify(state({}, { queue, review: "REVIEW_REQUIRED" })), "queued", queue);
		}
	});

	it("out of the queue, a required review is awaiting-approval", () => {
		assert.strictEqual(classify(state({}, { review: "REVIEW_REQUIRED" })), "awaiting-approval");
	});

	it("out of the queue, no review, approved or changes requested is awaiting-checks", () => {
		assert.strictEqual(classify(state({})), "awaiting-checks");
		assert.strictEqual(classify(state({}, { review: "APPROVED" })), "awaiting-checks");
		assert.strictEqual(classify(state({}, { review: "CHANGES_REQUESTED" })), "awaiting-checks");
	});
});

const SENTINEL = "ghp_SENTINEL0123456789abcdefSENTINEL";

const withEnv = (env: Record<string, string>) => ConfigProvider.layer(ConfigProvider.fromUnknown(env));

describe("resolveToken", () => {
	it.effect("an injected token wins and nothing else is asked", () => {
		const gh = fakeSpawner({ stdout: "from-gh\n", code: 0 });
		return Effect.gen(function* () {
			const token = yield* resolveToken(Option.some(Redacted.make("injected")));
			assert.strictEqual(Redacted.value(token), "injected");
			assert.deepStrictEqual(gh.commands, []);
		}).pipe(Effect.provide(gh.layer), Effect.provide(withEnv({ GH_TOKEN: "env", GITHUB_TOKEN: "env2" })));
	});

	it.effect("GH_TOKEN comes before GITHUB_TOKEN", () => {
		const gh = fakeSpawner({ stdout: "from-gh\n", code: 0 });
		return Effect.gen(function* () {
			assert.strictEqual(Redacted.value(yield* resolveToken(Option.none())), "gh-env");
			assert.deepStrictEqual(gh.commands, []);
		}).pipe(Effect.provide(gh.layer), Effect.provide(withEnv({ GH_TOKEN: "gh-env", GITHUB_TOKEN: "github-env" })));
	});

	it.effect("an empty GH_TOKEN counts as unset: GITHUB_TOKEN answers", () => {
		const gh = fakeSpawner({ stdout: "from-gh\n", code: 0 });
		return Effect.gen(function* () {
			assert.strictEqual(Redacted.value(yield* resolveToken(Option.some(Redacted.make("  ")))), "github-env");
		}).pipe(Effect.provide(gh.layer), Effect.provide(withEnv({ GH_TOKEN: "", GITHUB_TOKEN: "github-env" })));
	});

	it.effect("with no variable set, `gh auth token` answers, trimmed", () => {
		const gh = fakeSpawner({ stdout: "from-gh\n", code: 0 });
		return Effect.gen(function* () {
			assert.strictEqual(Redacted.value(yield* resolveToken(Option.none())), "from-gh");
			assert.deepStrictEqual(gh.commands, [["gh", "auth", "token"]]);
		}).pipe(Effect.provide(gh.layer), Effect.provide(withEnv({})));
	});

	it.effect("gh exiting non-zero is no-token, even when it printed something", () => {
		const gh = fakeSpawner({ stdout: "not a token\n", code: 1 });
		return Effect.gen(function* () {
			const error = yield* Effect.flip(resolveToken(Option.none()));
			assert.strictEqual(error.code, "no-token");
			assert.strictEqual(error.checkout, "");
		}).pipe(Effect.provide(gh.layer), Effect.provide(withEnv({})));
	});

	it.effect("the token never appears in the value's string or JSON forms", () => {
		const gh = fakeSpawner({ stdout: `${SENTINEL}\n`, code: 0 });
		return Effect.gen(function* () {
			const token = yield* resolveToken(Option.none());
			assert.strictEqual(Redacted.value(token), SENTINEL, "control: the sentinel is the token");
			assert.notInclude(String(token), SENTINEL);
			assert.notInclude(JSON.stringify({ token }), SENTINEL);
		}).pipe(Effect.provide(gh.layer), Effect.provide(withEnv({})));
	});
});
