import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Git } from "@effected/git";
import type { ActorPattern } from "@okfit/core";
import { OkfitConfig } from "@okfit/core";
import { RepositoryTrust } from "@okfit/profiles";
import { Cause, DateTime, Effect, Exit, Layer, Option, Runtime } from "effect";
import type { BundleEntry } from "../../src/config/set.js";
import { planVerifySet } from "../../src/verify/plan.js";
import { loadPickerCandidates, loadStaleCandidates } from "../../src/verify/run.js";
import { entryOf, setOf } from "../utils/entry.js";
import { TestPlatform } from "../utils/platform.js";

describe("planVerifySet", () => {
	const NOW = DateTime.makeUnsafe("2026-10-09T00:00:00Z");
	const config = OkfitConfig.merge(OkfitConfig.DEFAULTS, {
		types: { Decision: { require_verified: true }, Module: {} },
		extensions: {},
	});
	const strict = OkfitConfig.merge(config, { actors: { humans: ["human:grace" as ActorPattern] }, extensions: {} });
	const decision = (title: string, extra = ""): string =>
		`---\ntype: Decision\ntitle: ${title}\n${extra}---\n\n# ${title}\n`;
	const stale = 'stale_after: "2026-01-01T00:00:00Z"\n';

	/** Git whose identity is answered by the repository (cwd) it is asked about; a cwd with no entry has none. */
	const gitOf = (identities: Readonly<Record<string, { name?: string; email?: string; actor?: string }>>) =>
		Layer.mergeAll(
			Git.layerTest({
				configGet: (cwd, key) => {
					const who = identities[cwd];
					const value =
						key === "user.name"
							? who?.name
							: key === "user.email"
								? who?.email
								: key === "okfit.actor"
									? who?.actor
									: undefined;
					return Effect.succeed(Option.fromNullishOr(value));
				},
			}),
			TestPlatform,
		);

	const withRoots = <A, E, R>(
		count: number,
		files: ReadonlyArray<readonly [string, string]>,
		body: (roots: ReadonlyArray<string>) => Effect.Effect<A, E, R>,
	) =>
		Effect.gen(function* () {
			const roots: Array<string> = [];
			try {
				for (let i = 0; i < count; i++) {
					const root = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "okfit-plan-")));
					roots.push(root);
					yield* Effect.promise(() => mkdir(join(root, "decisions")));
					for (const [name, text] of files) yield* Effect.promise(() => writeFile(join(root, name), text));
				}
				return yield* body(roots);
			} finally {
				for (const root of roots) yield* Effect.promise(() => rm(root, { recursive: true, force: true }));
			}
		});

	const entry = (root: string, name: string, over: Partial<BundleEntry> = {}): BundleEntry =>
		entryOf(root, "read-write", { name, config, ...over });
	const ada = { name: "Ada", email: "ada@example.com" };
	const base = {
		candidates: "unverified" as const,
		dryRun: false,
		now: NOW,
	};
	const FILES: ReadonlyArray<readonly [string, string]> = [
		["decisions/a.md", decision("A")],
		["decisions/b.md", decision("B", stale)],
	];

	it.effect("a writable bundle is Ready with its identity and candidates", () =>
		withRoots(1, FILES, ([root]) =>
			Effect.gen(function* () {
				const e = entry(root as string, "kb");
				const plan = yield* planVerifySet({ ...base, set: setOf([e]), entries: [e] });
				const expected = yield* loadPickerCandidates({
					bundleRoot: e.root,
					projectRoot: e.projectRoot,
					config: e.config,
					now: NOW,
				});
				const [only] = plan.bundles;
				assert.strictEqual(plan.bundles.length, 1);
				assert.strictEqual(only?._tag, "Ready");
				if (only?._tag !== "Ready") return;
				assert.strictEqual(only.by, "human:ada");
				assert.deepStrictEqual(only.candidates, expected.candidates);
				assert.deepStrictEqual(only.leftOut, expected.leftOut);
				assert.isAbove(only.candidates.length, 0);
			}).pipe(Effect.provide(gitOf({ [root as string]: ada }))),
		),
	);

	it.effect('candidates: "stale" uses the stale loader', () =>
		withRoots(1, FILES, ([root]) =>
			Effect.gen(function* () {
				const e = entry(root as string, "kb");
				const plan = yield* planVerifySet({ ...base, candidates: "stale", set: setOf([e]), entries: [e] });
				const expected = yield* loadStaleCandidates({
					bundleRoot: e.root,
					projectRoot: e.projectRoot,
					config: e.config,
					now: NOW,
				});
				const [only] = plan.bundles;
				assert.strictEqual(only?._tag, "Ready");
				if (only?._tag !== "Ready") return;
				assert.deepStrictEqual(
					only.candidates.map((row) => row.id),
					["decisions/b"],
				);
				assert.deepStrictEqual(only.candidates, expected.candidates);
			}).pipe(Effect.provide(gitOf({ [root as string]: ada }))),
		),
	);

	it.effect('candidates: "none" is Ready with no candidates', () =>
		withRoots(1, FILES, ([root]) =>
			Effect.gen(function* () {
				const e = entry(root as string, "kb");
				const plan = yield* planVerifySet({ ...base, candidates: "none", set: setOf([e]), entries: [e] });
				const [only] = plan.bundles;
				assert.strictEqual(only?._tag, "Ready");
				if (only?._tag !== "Ready") return;
				assert.strictEqual(only.by, "human:ada");
				assert.deepStrictEqual(only.candidates, []);
				assert.deepStrictEqual(only.leftOut, []);
			}).pipe(Effect.provide(gitOf({ [root as string]: ada }))),
		),
	);

	it.effect("a read-only bundle is Refused read-only with pending and exit 0", () =>
		withRoots(1, FILES, ([root]) =>
			Effect.gen(function* () {
				const e = entryOf(root as string, "read", { name: "vendor", config });
				const plan = yield* planVerifySet({ ...base, set: setOf([e]), entries: [e] });
				const [only] = plan.bundles;
				assert.strictEqual(only?._tag, "Refused");
				if (only?._tag !== "Refused") return;
				assert.strictEqual(only.reason, "read-only");
				assert.strictEqual(only.exitCode, 0);
				assert.strictEqual(only.pending, 2);
				assert.include(only.message, "vendor");
			}).pipe(Effect.provide(gitOf({ [root as string]: ada }))),
		),
	);

	it.effect("a read-only bundle with no identity is Refused read-only without pending", () =>
		withRoots(1, FILES, ([root]) =>
			Effect.gen(function* () {
				const e = entryOf(root as string, "read", { name: "vendor", config });
				const plan = yield* planVerifySet({ ...base, set: setOf([e]), entries: [e] });
				const [only] = plan.bundles;
				assert.strictEqual(only?._tag, "Refused");
				if (only?._tag !== "Refused") return;
				assert.strictEqual(only.reason, "read-only");
				assert.isUndefined(only.pending);
			}).pipe(Effect.provide(gitOf({}))),
		),
	);

	it.effect("a read-only bundle is Ready under dryRun", () =>
		withRoots(1, FILES, ([root]) =>
			Effect.gen(function* () {
				const e = entryOf(root as string, "read", { name: "vendor", config });
				const plan = yield* planVerifySet({ ...base, dryRun: true, set: setOf([e]), entries: [e] });
				assert.strictEqual(plan.bundles[0]?._tag, "Ready");
			}).pipe(Effect.provide(gitOf({ [root as string]: ada }))),
		),
	);

	it.effect("a bundle whose [actors].humans refuses the identity is Refused actor-not-allowed", () =>
		withRoots(1, FILES, ([root]) =>
			Effect.gen(function* () {
				const e = entry(root as string, "kb", { config: strict });
				const plan = yield* planVerifySet({ ...base, set: setOf([e]), entries: [e] });
				const [only] = plan.bundles;
				assert.strictEqual(only?._tag, "Refused");
				if (only?._tag !== "Refused") return;
				assert.strictEqual(only.reason, "actor-not-allowed");
				// the code `okfit verify` exits with today for this failure: the CLI's typed-failure fallback
				assert.strictEqual(only.exitCode, 3);
				assert.include(only.message, "human:ada is not in [actors].humans");
				assert.isUndefined(only.pending);
			}).pipe(Effect.provide(gitOf({ [root as string]: ada }))),
		),
	);

	it.effect("a bundle with no git identity is Refused no-identity, no pending", () =>
		withRoots(1, FILES, ([root]) =>
			Effect.gen(function* () {
				const e = entry(root as string, "kb");
				const plan = yield* planVerifySet({ ...base, set: setOf([e]), entries: [e] });
				const [only] = plan.bundles;
				assert.strictEqual(only?._tag, "Refused");
				if (only?._tag !== "Refused") return;
				assert.strictEqual(only.reason, "no-identity");
				assert.strictEqual(only.exitCode, 3);
				assert.isUndefined(only.pending);
			}).pipe(Effect.provide(gitOf({}))),
		),
	);

	it.effect("a bundle that fails to load is Refused unreadable and the others are still planned", () =>
		withRoots(2, FILES, ([first, second]) =>
			Effect.gen(function* () {
				const gone = join(first as string, "missing");
				const a = entry(gone, "gone", { projectRoot: first as string });
				const b = entry(second as string, "kb");
				const plan = yield* planVerifySet({ ...base, set: setOf([a, b]), entries: [a, b] });
				assert.deepStrictEqual(
					plan.bundles.map((bundle) => (bundle._tag === "Refused" ? bundle.reason : bundle._tag)),
					["unreadable", "Ready"],
				);
				const [refused] = plan.bundles;
				assert.strictEqual(refused?._tag === "Refused" ? refused.exitCode : undefined, 3);
			}).pipe(Effect.provide(gitOf({ [first as string]: ada, [second as string]: ada }))),
		),
	);

	it.effect("each bundle is planned with its own identity", () => {
		// filled once the roots exist; the fake git reads it when asked
		const identities: Record<string, { name?: string; email?: string; actor?: string }> = {};
		return withRoots(2, FILES, ([first, second]) =>
			Effect.gen(function* () {
				identities[first as string] = { actor: "human:grace" };
				identities[second as string] = ada;
				const a = entry(first as string, "one");
				const b = entry(second as string, "two");
				const plan = yield* planVerifySet({ ...base, set: setOf([a, b]), entries: [a, b] });
				assert.deepStrictEqual(
					plan.bundles.map((bundle) => (bundle._tag === "Ready" ? bundle.by : bundle._tag)),
					["human:grace", "human:ada"],
				);
			}),
		).pipe(Effect.provide(gitOf(identities)));
	});

	it.effect("bundles come back in entries order, whatever their names and outcomes", () =>
		withRoots(4, FILES, ([zeta, alpha, mid, beta]) =>
			Effect.gen(function* () {
				const entries = [
					entry(zeta as string, "zeta"),
					entryOf(alpha as string, "read", { name: "alpha", config }),
					entry(mid as string, "mid"),
					entry(beta as string, "beta", { config: strict }),
				];
				const plan = yield* planVerifySet({ ...base, set: setOf(entries), entries });
				assert.deepStrictEqual(
					plan.bundles.map((bundle) => [bundle.entry.name, bundle._tag === "Refused" ? bundle.reason : bundle._tag]),
					[
						["zeta", "Ready"],
						["alpha", "read-only"],
						["mid", "Ready"],
						["beta", "actor-not-allowed"],
					],
				);
			}).pipe(
				Effect.provide(
					gitOf({ [zeta as string]: ada, [alpha as string]: ada, [mid as string]: ada, [beta as string]: ada }),
				),
			),
		),
	);

	it.effect("no entries plan to no bundles", () =>
		Effect.gen(function* () {
			const plan = yield* planVerifySet({ ...base, set: setOf([]), entries: [] });
			assert.deepStrictEqual(plan.bundles, []);
		}).pipe(Effect.provide(gitOf({}))),
	);

	it.effect('candidates: "none" under dryRun is Ready for a read-only bundle', () =>
		withRoots(1, FILES, ([root]) =>
			Effect.gen(function* () {
				const e = entryOf(root as string, "read", { name: "vendor", config });
				const plan = yield* planVerifySet({ ...base, candidates: "none", dryRun: true, set: setOf([e]), entries: [e] });
				const [only] = plan.bundles;
				assert.strictEqual(only?._tag, "Ready");
				if (only?._tag !== "Ready") return;
				assert.strictEqual(only.by, "human:ada");
				assert.deepStrictEqual(only.candidates, []);
			}).pipe(Effect.provide(gitOf({ [root as string]: ada }))),
		),
	);

	it.effect('candidates: "none" on a read-only bundle is Refused read-only with no pending', () =>
		withRoots(1, FILES, ([root]) =>
			Effect.gen(function* () {
				const e = entryOf(root as string, "read", { name: "vendor", config });
				const plan = yield* planVerifySet({ ...base, candidates: "none", set: setOf([e]), entries: [e] });
				const [only] = plan.bundles;
				assert.strictEqual(only?._tag, "Refused");
				if (only?._tag !== "Refused") return;
				assert.strictEqual(only.reason, "read-only");
				assert.strictEqual(only.exitCode, 0);
				assert.isUndefined(only.pending);
			}).pipe(Effect.provide(gitOf({ [root as string]: ada }))),
		),
	);

	/** A fake git whose identity read fails with `failure`, for a failure no real loader raises today. */
	const failingGit = (failure: Effect.Effect<never>) =>
		Layer.mergeAll(Git.layerTest({ configGet: () => failure }), TestPlatform);

	it.effect("a typed failure that carries an exit-code marker keeps it", () =>
		withRoots(1, FILES, ([root]) =>
			Effect.gen(function* () {
				class MarkedFailure extends Error {
					readonly _tag = "MarkedFailure";
					readonly [Runtime.errorExitCode] = 64;
				}
				const e = entry(root as string, "kb");
				const plan = yield* planVerifySet({ ...base, set: setOf([e]), entries: [e] }).pipe(
					Effect.provide(failingGit(Effect.fail(new MarkedFailure("marked")) as unknown as Effect.Effect<never>)),
				);
				const [only] = plan.bundles;
				assert.strictEqual(only?._tag, "Refused");
				if (only?._tag !== "Refused") return;
				// no error a loader raises today carries a marker, so this one is injected through the fake git
				assert.strictEqual(only.reason, "unreadable");
				assert.strictEqual(only.exitCode, 64);
				assert.strictEqual(only.message, "marked");
			}),
		),
	);

	it.effect("a defect propagates and is not demoted to an unreadable bundle", () =>
		withRoots(1, FILES, ([root]) =>
			Effect.gen(function* () {
				const e = entry(root as string, "kb");
				const exit = yield* Effect.exit(planVerifySet({ ...base, set: setOf([e]), entries: [e] })).pipe(
					Effect.provide(failingGit(Effect.die("boom"))),
				);
				assert.isTrue(Exit.isFailure(exit));
				if (!Exit.isFailure(exit)) return;
				assert.isTrue(Cause.hasDies(exit.cause));
				assert.isFalse(Cause.hasFails(exit.cause));
			}),
		),
	);

	it.effect(
		"each bundle's git reads run under its own trust: the consumer's pinned, a declared checkout's sealed",
		() => {
			// what the identity read of each repository saw; nothing in the fake git depends on trust, so this is the only witness
			const seen = new Map<string, { readonly consumer: boolean; readonly sealed: boolean }>();
			const git = Layer.mergeAll(
				Git.layerTest({
					configGet: (cwd, key) =>
						Effect.gen(function* () {
							seen.set(cwd, yield* RepositoryTrust);
							return Option.fromNullishOr(
								key === "user.name" ? ada.name : key === "user.email" ? ada.email : undefined,
							);
						}),
				}),
				TestPlatform,
			);
			return withRoots(2, FILES, ([own, theirs]) =>
				Effect.gen(function* () {
					const a = entry(own as string, "own");
					const b = entry(theirs as string, "theirs", { checkout: Option.some("pa") });
					yield* planVerifySet({ ...base, set: setOf([a, b]), entries: [a, b] });
					assert.deepStrictEqual(seen.get(own as string), { consumer: true, sealed: false });
					assert.deepStrictEqual(seen.get(theirs as string), { consumer: false, sealed: true });
				}).pipe(Effect.provide(git)),
			);
		},
	);

	it.effect("a refusal message is one clean line", () =>
		withRoots(1, FILES, ([root]) =>
			Effect.gen(function* () {
				const hostile = "evil\u001b[31m\u202Ename\nsecond";
				const e = entryOf(root as string, "read", { name: hostile, config });
				const plan = yield* planVerifySet({ ...base, set: setOf([e]), entries: [e] });
				const [only] = plan.bundles;
				assert.strictEqual(only?._tag, "Refused");
				if (only?._tag !== "Refused") return;
				assert.include(only.message, "evil");
				assert.notMatch(only.message, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
			}).pipe(Effect.provide(gitOf({ [root as string]: ada }))),
		),
	);
});
