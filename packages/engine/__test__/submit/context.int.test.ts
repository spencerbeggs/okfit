/**
 * @module-tag int
 */

// `contributionRules` over a real checkout (a GitFixture remote cloned beside a consumer repository) with a fake GitHub:
// the field a session start reports for each writable checkout, and every way it is left off or `not-checked`.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, layer } from "@effect/vitest";
import { GitFixture } from "@effected/git/testing";
import { GitHubClient } from "@effected/github";
import { ConfigProvider, Effect, Layer, Option, Redacted } from "effect";
import type { BundleSet } from "../../src/config/set.js";
import { SubmitGitHub, contributionRules } from "../../src/submit/index.js";
import { withFakeGh } from "../utils/submit.js";
import { RULES_ROUTE, fakeGitHub, makeWorld, markersIn, submitPlatform } from "../utils/submitWorld.js";

const listed = (set: BundleSet) =>
	set.checkouts.map((entry) => ({
		name: entry.name,
		repo: entry.repo,
		path: entry.path,
		kind: entry.kind,
		managed: entry.managed,
		access: entry.access,
		state: entry.state,
		declaredIn: entry.declaredIn,
	}));

const TOKEN = { token: Option.some(Redacted.make("injected-test-token")) };
const noEnv = ConfigProvider.layer(ConfigProvider.fromUnknown({}));
const wire = (type: string) => ({ type, ruleset_id: 1, ruleset_source: "o/kb", ruleset_source_type: "Repository" });

const hanging = Layer.succeed(SubmitGitHub)({
	headChecks: () => Effect.succeed({ failedRequired: [] }),
	connect: () => GitHubClient.layerTest({ paginate: () => Effect.never } as never) as never,
});

const rulesGitHub = (rules: ReadonlyArray<unknown>) =>
	Layer.succeed(SubmitGitHub)({
		headChecks: () => Effect.succeed({ failedRequired: [] }),
		connect: () => GitHubClient.layerFixture({ paginate: { [RULES_ROUTE]: rules } }) as never,
	});

layer(submitPlatform)("contributionRules", (it) => {
	it.effect("a writable checkout with [contribute] gets its flow, signing and checked rules", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld('flow = "push"\n');
			const set = yield* world.set;
			const [only] = yield* contributionRules(set, listed(set), TOKEN);
			assert.deepStrictEqual(only?.submit, { flow: "push", sign: false, rules: "checked", mismatches: [] });
		}).pipe(Effect.provide(fakeGitHub().layer)),
	);

	it.effect("a mismatch with the live rules is listed", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld("");
			const set = yield* world.set;
			const [only] = yield* contributionRules(set, listed(set), TOKEN);
			assert.strictEqual(only?.submit?.rules, "checked");
			assert.strictEqual(only?.submit?.mismatches.length, 1);
			assert.include(only?.submit?.mismatches[0] ?? "", "signed commits");
		}).pipe(Effect.provide(rulesGitHub([wire("required_signatures")]))),
	);

	it.effect("a read-only checkout, and one with no [contribute], get no submit field", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld("");
			const set = yield* world.set;
			const readOnly = { ...set, checkouts: set.checkouts.map((entry) => ({ ...entry, access: "read" as const })) };
			const [a] = yield* contributionRules(readOnly, listed(readOnly), TOKEN);
			assert.isUndefined(a?.submit);
			const bare = yield* makeWorld(null);
			const bareSet = yield* bare.set;
			const [b] = yield* contributionRules(bareSet, listed(bareSet), TOKEN);
			assert.isUndefined(b?.submit);
		}).pipe(Effect.provide(fakeGitHub().layer)),
	);

	it.effect("no token at all is not-checked, never an error", () =>
		Effect.gen(function* () {
			const world = yield* makeWorld("");
			const set = yield* world.set;
			const [only] = yield* contributionRules(set, listed(set)).pipe(
				Effect.provide(withFakeGh({ stdout: "", code: 1 }).pipe(Layer.provideMerge(NodeServices.layer))),
				Effect.provide(noEnv),
			);
			assert.deepStrictEqual(only?.submit, { flow: "pull-request", sign: false, rules: "not-checked", mismatches: [] });
		}).pipe(Effect.provide(fakeGitHub().layer)),
	);

	it.effect(
		"a checkout whose git config okfit will not run git under is left without the field, and no hook runs",
		() =>
			Effect.gen(function* () {
				const world = yield* makeWorld("");
				const set = yield* world.set;
				const markers = join(world.dir, "markers");
				mkdirSync(markers, { recursive: true });
				const hook = join(world.checkout, ".git", "hooks", "post-checkout");
				writeFileSync(hook, `#!/bin/sh\ntouch '${join(markers, "ran")}'\n`, { mode: 0o755 });
				yield* GitFixture.git(world.checkout, ["config", "core.fsmonitor", `touch ${join(markers, "fsmonitor")}`]);
				const [only] = yield* contributionRules(set, listed(set), TOKEN);
				assert.isUndefined(only?.submit);
				assert.deepStrictEqual(markersIn(markers), []);
				// Control: the same checkout, run the plain way, does fire the armed fsmonitor.
				yield* GitFixture.git(world.checkout, ["status"]).pipe(Effect.ignore);
				assert.include(markersIn(markers), "fsmonitor");
			}).pipe(Effect.provide(fakeGitHub().layer)),
	);

	for (const [label, over] of [
		["a report-invalid checkout", { state: "invalid" as const, blocked: "config" as const }],
		["a not-initialized checkout", { blocked: "not-initialized" as const }],
	] as const) {
		it.effect(`${label} gets no submit, though the same checkout listed as present does`, () =>
			Effect.gen(function* () {
				const world = yield* makeWorld("");
				const set = yield* world.set;
				const out = yield* contributionRules(
					set,
					listed(set).map((row) => ({ ...row, ...over })),
					TOKEN,
				);
				assert.isUndefined(out[0]?.submit);
				// Control: unblocked, the same checkout is read and gets its field.
				const plain = yield* contributionRules(set, listed(set), TOKEN);
				assert.strictEqual(plain[0]?.submit?.rules, "checked");
			}).pipe(Effect.provide(fakeGitHub().layer)),
		);
	}
});

it.live("a rules read that never answers is not-checked within the budget", () =>
	Effect.gen(function* () {
		const world = yield* makeWorld("");
		const set = yield* world.set;
		const started = Date.now();
		const [only] = yield* contributionRules(set, listed(set), { ...TOKEN, timeoutMillis: 200 });
		assert.strictEqual(only?.submit?.rules, "not-checked");
		assert.isBelow(Date.now() - started, 1500);
	}).pipe(Effect.provide(hanging), Effect.provide(submitPlatform), Effect.scoped),
);

it.live("one deadline bounds the whole pass: unfinished checkouts get no submit, finished ones keep theirs", () =>
	Effect.gen(function* () {
		const world = yield* makeWorld("");
		const set = yield* world.set;
		const [fast] = listed(set);
		if (fast === undefined) return assert.fail("no checkout");
		const slowEntry = set.checkouts[0];
		if (slowEntry === undefined) return assert.fail("no entry");
		const both = {
			...set,
			checkouts: [...set.checkouts, { ...slowEntry, name: "slow", repo: "github.com/o/slow" }],
		};
		const rows = [fast, { ...fast, name: "slow", repo: "github.com/o/slow" }];
		const started = Date.now();
		const out = yield* contributionRules(both, rows, { ...TOKEN, timeoutMillis: 5000, deadlineMillis: 400 });
		assert.isBelow(Date.now() - started, 2000);
		assert.strictEqual(out[0]?.submit?.rules, "checked");
		assert.isUndefined(out[1]?.submit);
	}).pipe(
		Effect.provide(
			Layer.succeed(SubmitGitHub)({
				headChecks: () => Effect.succeed({ failedRequired: [] }),
				connect: () =>
					GitHubClient.layerTest({
						paginate: (_route: unknown, params: { readonly repo?: string }) =>
							params.repo === "slow" ? Effect.never : Effect.succeed([]),
					} as never) as never,
			}),
		),
		Effect.provide(submitPlatform),
		Effect.scoped,
	),
);
