import { assert, describe, it } from "@effect/vitest";
import type { GitHubError, RawFailure, RecordedCall } from "@effected/github";
import {
	BranchRulesSummary,
	GitHubClient,
	GitHubFixtures,
	PullRequestRule,
	RequiredSignaturesRule,
	RuleOrigin,
	UpdateRule,
} from "@effected/github";
import { MemoryFileSystem } from "@effected/memfs";
import { AppDirs, Xdg, XdgPaths } from "@effected/xdg";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import type { SubmitPolicy } from "../../src/submit/index.js";
import { checkRules, readRules } from "../../src/submit/index.js";

const policy = (over: Partial<SubmitPolicy> = {}): SubmitPolicy => ({
	flow: "pull-request",
	branchPattern: "okf/{topic}",
	merge: "auto-squash",
	sign: false,
	repoRequiresSign: false,
	needsApproval: [],
	...over,
});

const origin = RuleOrigin.make({});
const signed = [RequiredSignaturesRule.make({ type: "required_signatures", origin })];
const blocked = [UpdateRule.make({ type: "update", origin, updateAllowsFetchAndMerge: false })];
const summary = (rules: Parameters<typeof BranchRulesSummary.fromRules>[0]) => BranchRulesSummary.fromRules(rules);

describe("checkRules", () => {
	it("a direct push into a blocked branch is push-blocked", () => {
		const found = checkRules(policy({ flow: "push" }), summary(blocked));
		assert.deepStrictEqual(
			found.map((m) => m.code),
			["push-blocked"],
		);
	});

	it("a pull-request flow is not push-blocked", () => {
		assert.deepStrictEqual(checkRules(policy(), summary(blocked)), []);
	});

	it("required signatures without signing is signing-required", () => {
		assert.deepStrictEqual(
			checkRules(policy(), summary(signed)).map((m) => m.code),
			["signing-required"],
		);
		// The message names the [contribute] key as the config spells it.
		const [mismatch] = checkRules(policy(), summary(signed));
		assert.include(mismatch?.message ?? "", "signed = true in [contribute]");
		assert.notInclude(mismatch?.message ?? "", " sign = true in [contribute]");
	});

	it("a pull-request flow with signatures required and sign: true has no mismatch", () => {
		assert.deepStrictEqual(checkRules(policy({ sign: true }), summary(signed)), []);
	});

	it("an unrelated pull_request rule is no mismatch for a push", () => {
		const pr = [
			PullRequestRule.make({
				type: "pull_request",
				origin,
				dismissStaleReviewsOnPush: false,
				requireCodeOwnerReview: false,
				requireLastPushApproval: false,
				requiredApprovingReviewCount: 1,
				requiredReviewThreadResolution: false,
			}),
		];
		assert.deepStrictEqual(
			checkRules(policy({ flow: "push" }), summary(pr)).map((m) => m.code),
			["push-blocked"],
		);
	});
});

const HOME = "/home";
const xdg = Xdg.layerFrom(
	XdgPaths.make({
		home: HOME,
		configHome: `${HOME}/.config`,
		dataHome: `${HOME}/.local/share`,
		cacheHome: `${HOME}/.cache`,
		stateHome: `${HOME}/.local/state`,
		configDirs: [],
		dataDirs: [],
	}),
);
const env = AppDirs.layer({ namespace: "okfit", dirs: { cache: "/cache" } }).pipe(
	Layer.provideMerge(xdg),
	Layer.provideMerge(MemoryFileSystem.layerWithPath()),
);

const ROUTE = "GET /repos/{owner}/{repo}/rules/branches/{branch}";
const wire = (type: string) => ({ type, ruleset_id: 1, ruleset_source: "o/kit", ruleset_source_type: "Repository" });
const RULES_FILE = "/cache/submit-rules/o__kit__main.json";
const seeded = (text: string) =>
	AppDirs.layer({ namespace: "okfit", dirs: { cache: "/cache" } }).pipe(
		Layer.provideMerge(xdg),
		Layer.provideMerge(MemoryFileSystem.layerWithPath({ [RULES_FILE]: text })),
	);
const OPTIONS = { maxAgeSeconds: 3600, timeoutMillis: 2000 };

/** A recorded-response client; `requested` lists every call it served. */
const fixture = (answer: ReadonlyArray<unknown> | GitHubError | RawFailure) => {
	const requested: Array<RecordedCall> = [];
	return { requested, layer: GitHubClient.layerFixture({ paginate: { [ROUTE]: answer }, requested }) };
};

const fresh = (fetchedAt: number, signedCommits: boolean, id = { repo: "github.com/o/kit", branch: "main" }) =>
	JSON.stringify({
		...id,
		fetchedAt,
		rules: {
			mergeQueue: false,
			signedCommits,
			pullRequest: { _tag: "None" },
			requiredChecks: [],
			directPushBlocked: false,
		},
	});

describe("readRules", () => {
	it.effect("a non-GitHub host is not-github with no call", () => {
		const { requested, layer } = fixture([]);
		return Effect.gen(function* () {
			const result = yield* readRules("gitlab.com/o/kit", "main", OPTIONS);
			assert.deepStrictEqual(result, { _tag: "NotChecked", reason: "not-github" });
			assert.strictEqual(requested.length, 0);
		}).pipe(Effect.provide(layer), Effect.provide(env));
	});

	it.effect("a miss reads GitHub once, summarises, caches and compares with the policy", () => {
		const { requested, layer } = fixture([wire("required_signatures")]);
		return Effect.gen(function* () {
			const volume = yield* MemoryFileSystem.Volume;
			const result = yield* readRules("github.com/o/kit", "main", { ...OPTIONS, policy: policy() });
			assert.strictEqual(result._tag, "Checked");
			if (result._tag === "Checked") {
				assert.isTrue(result.rules.signedCommits);
				assert.deepStrictEqual(
					result.mismatches.map((m) => m.code),
					["signing-required"],
				);
			}
			assert.strictEqual(requested.length, 1);
			assert.isDefined(volume.text(RULES_FILE));
		}).pipe(Effect.provide(layer), Effect.provide(env));
	});

	it.effect("a fresh cache hit makes no call", () => {
		const { requested, layer } = fixture([]);
		return Effect.gen(function* () {
			yield* TestClock.setTime(1_000_000);
			const result = yield* readRules("github.com/o/kit", "main", OPTIONS);
			assert.strictEqual(result._tag, "Checked");
			if (result._tag === "Checked") assert.isTrue(result.rules.signedCommits);
			assert.strictEqual(requested.length, 0);
		}).pipe(
			Effect.provide(layer),
			Effect.provide(
				AppDirs.layer({ namespace: "okfit", dirs: { cache: "/cache" } }).pipe(
					Layer.provideMerge(xdg),
					Layer.provideMerge(MemoryFileSystem.layerWithPath({ [RULES_FILE]: fresh(1_000_000 - 60_000, true) })),
				),
			),
		);
	});

	it.effect("a stale cache calls once and rewrites", () => {
		const { requested, layer } = fixture([]);
		return Effect.gen(function* () {
			const volume = yield* MemoryFileSystem.Volume;
			yield* TestClock.setTime(10_000_000);
			const result = yield* readRules("github.com/o/kit", "main", OPTIONS);
			assert.strictEqual(result._tag, "Checked");
			if (result._tag === "Checked") assert.isFalse(result.rules.signedCommits);
			assert.strictEqual(requested.length, 1);
			assert.strictEqual(JSON.parse(volume.text(RULES_FILE) ?? "{}").fetchedAt, 10_000_000);
		}).pipe(
			Effect.provide(layer),
			Effect.provide(
				AppDirs.layer({ namespace: "okfit", dirs: { cache: "/cache" } }).pipe(
					Layer.provideMerge(xdg),
					Layer.provideMerge(MemoryFileSystem.layerWithPath({ [RULES_FILE]: fresh(0, true) })),
				),
			),
		);
	});

	it.effect("a corrupt cache file is a miss", () => {
		const { requested, layer } = fixture([]);
		return Effect.gen(function* () {
			const result = yield* readRules("github.com/o/kit", "main", OPTIONS);
			assert.strictEqual(result._tag, "Checked");
			assert.strictEqual(requested.length, 1);
		}).pipe(
			Effect.provide(layer),
			Effect.provide(
				AppDirs.layer({ namespace: "okfit", dirs: { cache: "/cache" } }).pipe(
					Layer.provideMerge(xdg),
					Layer.provideMerge(MemoryFileSystem.layerWithPath({ [RULES_FILE]: "{nope" })),
				),
			),
		);
	});

	it.effect("a 404 is no-permission", () => {
		const { layer } = fixture(GitHubFixtures.failure({ status: 404, body: { message: "Not Found" } }));
		return Effect.gen(function* () {
			assert.deepStrictEqual(yield* readRules("github.com/o/kit", "main", OPTIONS), {
				_tag: "NotChecked",
				reason: "no-permission",
			});
		}).pipe(Effect.provide(layer), Effect.provide(env));
	});

	it.effect("a 403 is no-permission", () => {
		const { layer } = fixture(GitHubFixtures.failure({ status: 403, body: { message: "Forbidden" } }));
		return Effect.gen(function* () {
			assert.deepStrictEqual(yield* readRules("github.com/o/kit", "main", OPTIONS), {
				_tag: "NotChecked",
				reason: "no-permission",
			});
		}).pipe(Effect.provide(layer), Effect.provide(env));
	});

	it.effect("a 401 is no-token", () => {
		const { layer } = fixture(GitHubFixtures.failure({ status: 401, body: { message: "Bad credentials" } }));
		return Effect.gen(function* () {
			assert.deepStrictEqual(yield* readRules("github.com/o/kit", "main", OPTIONS), {
				_tag: "NotChecked",
				reason: "no-token",
			});
		}).pipe(Effect.provide(layer), Effect.provide(env));
	});

	it.effect("defaults apply per field: only a policy is enough, and a cache hit computes mismatches", () => {
		const { requested, layer } = fixture([]);
		return Effect.gen(function* () {
			yield* TestClock.setTime(1_000_000);
			const result = yield* readRules("github.com/o/kit", "main", { policy: policy() });
			assert.strictEqual(requested.length, 0);
			assert.strictEqual(result._tag, "Checked");
			if (result._tag === "Checked") {
				assert.deepStrictEqual(
					result.mismatches.map((m) => m.code),
					["signing-required"],
				);
			}
		}).pipe(Effect.provide(layer), Effect.provide(seeded(fresh(1_000_000 - 60_000, true))));
	});

	it.effect("a cache record for another repo or branch (same file segment) is a miss", () => {
		const { requested, layer } = fixture([]);
		return Effect.gen(function* () {
			yield* TestClock.setTime(1_000_000);
			const result = yield* readRules("github.com/o/kit", "main", OPTIONS);
			assert.strictEqual(requested.length, 1);
			if (result._tag === "Checked") assert.isFalse(result.rules.signedCommits);
		}).pipe(
			Effect.provide(layer),
			Effect.provide(seeded(fresh(1_000_000 - 60_000, true, { repo: "github.com/o/kit", branch: "ma/in" }))),
		);
	});

	it.effect("a cache record from the future is a miss", () => {
		const { requested, layer } = fixture([]);
		return Effect.gen(function* () {
			yield* TestClock.setTime(1_000_000);
			yield* readRules("github.com/o/kit", "main", OPTIONS);
			assert.strictEqual(requested.length, 1);
		}).pipe(Effect.provide(layer), Effect.provide(seeded(fresh(2_000_000, true))));
	});

	it.effect("a rate limit is offline", () => {
		const { layer } = fixture(
			GitHubFixtures.failure({
				status: 429,
				headers: { "retry-after": "60" },
				body: { message: "rate limit" },
			}),
		);
		return Effect.gen(function* () {
			assert.deepStrictEqual(yield* readRules("github.com/o/kit", "main", OPTIONS), {
				_tag: "NotChecked",
				reason: "offline",
			});
		}).pipe(Effect.provide(layer), Effect.provide(env));
	});

	it.effect("a 502 is offline", () => {
		const { layer } = fixture(GitHubFixtures.failure({ status: 502, body: { message: "Bad Gateway" } }));
		return Effect.gen(function* () {
			assert.deepStrictEqual(yield* readRules("github.com/o/kit", "main", OPTIONS), {
				_tag: "NotChecked",
				reason: "offline",
			});
		}).pipe(Effect.provide(layer), Effect.provide(env));
	});

	it.effect("a call that outlasts the timeout is offline", () =>
		Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(readRules("github.com/o/kit", "main", OPTIONS));
			yield* TestClock.adjust(2001);
			assert.deepStrictEqual(yield* Fiber.join(fiber), { _tag: "NotChecked", reason: "offline" });
		}).pipe(Effect.provide(GitHubClient.layerTest({ paginate: (() => Effect.never) as never })), Effect.provide(env)),
	);
});
