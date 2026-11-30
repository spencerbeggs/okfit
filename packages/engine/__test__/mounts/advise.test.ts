// What `context` says about each declared checkout comes from the same report `okfit bundles` lists, read cheaply: a
// present checkout is never asked of git, a missing managed one is (a leftover module directory), and a declaration
// the list reports as `config`-invalid stays invalid.

import { assert, describe, it } from "@effect/vitest";
import type { Git } from "@effected/git";
import type { MountPlumbing } from "@okfit/engine";
import { adviseCheckouts, applyCheckoutReports } from "@okfit/engine";
import type { FileSystem, Path } from "effect";
import { Effect, Layer, Option } from "effect";
import { report } from "../utils/checkoutReport.js";
import { initRepo, withDir } from "../utils/git.js";
import { GitAndPlatform, recordingMounts } from "../utils/mountRun.js";
import { setAt, writeTree } from "../utils/set.js";

const over = <A, E>(
	rec: ReturnType<typeof recordingMounts>,
	program: Effect.Effect<A, E, MountPlumbing | Git | FileSystem.FileSystem | Path.Path>,
) => program.pipe(Effect.provide(Layer.mergeAll(rec.layer, GitAndPlatform)));

const checkout = (name: string, extra: string, path = name) =>
	`[checkouts.${name}]\nrepo = "o/${name}"\npath = "${path}"\n${extra}\n`;

describe("adviseCheckouts", () => {
	it.effect("asks git nothing about a present checkout and only the missing managed ones", () =>
		withDir("okfit-advise-", (dir) =>
			Effect.gen(function* () {
				initRepo(dir);
				yield* writeTree(dir, {
					"okfit.toml":
						checkout("here", 'kind = "clone"') +
						checkout("gone", 'kind = "clone"') +
						checkout("plain", 'kind = "path"'),
					"here/readme.md": "r",
				});
				const set = yield* setAt(dir);
				const rec = recordingMounts({
					inspect: () => Effect.succeed({ _tag: "Missing", leftoverModule: ".git/modules/gone" }),
				});
				const reports = yield* over(rec, adviseCheckouts(set));
				assert.deepStrictEqual(
					reports.map((row) => [row.name, row.state]),
					[
						["here", "present"],
						["gone", "missing"],
						["plain", "missing"],
					],
				);
				assert.deepStrictEqual(
					rec.calls.map((call) => call.spec.name),
					["gone"],
					"only the missing managed checkout was asked",
				);
				assert.deepStrictEqual(reports[1]?.leftoverModule, Option.some(".git/modules/gone"));
			}),
		),
	);

	it.effect("a declaration the list reports as config-invalid is invalid here too, with no plumbing call", () =>
		withDir("okfit-advise-", (dir) =>
			Effect.gen(function* () {
				initRepo(dir);
				yield* writeTree(dir, {
					"okfit.toml": checkout("docsub", 'kind = "submodule"'),
					"okfit.local.toml": '[checkouts.docsub]\npath = "elsewhere/docs2"\n',
				});
				const set = yield* setAt(dir);
				const rec = recordingMounts();
				const reports = yield* over(rec, adviseCheckouts(set));
				assert.strictEqual(reports[0]?.state, "invalid");
				assert.deepStrictEqual(reports[0]?.reason, Option.some("config"));
				assert.deepStrictEqual(rec.calls, []);
			}),
		),
	);
});

describe("applyCheckoutReports", () => {
	const base = {
		name: "x",
		repo: "o/x",
		path: "x",
		kind: "submodule" as const,
		managed: true,
		access: "read-write" as const,
		declaredIn: "project" as const,
		state: "not-mounted" as const,
	};

	it("marks a leftover module as blocked, leaves the state, and an invalid config row invalid and blocked", () => {
		const out = applyCheckoutReports(
			[base, { ...base, name: "y", state: "present" }, { ...base, name: "z" }],
			[
				report({ name: "x", leftoverModule: Option.some(".git/modules/x") }),
				report({ name: "y", state: "invalid", reason: Option.some("config") }),
				report({ name: "z" }),
			],
		);
		assert.deepStrictEqual(
			out.map((row) => [row.name, row.state, row.blocked]),
			[
				["x", "not-mounted", "leftover-module"],
				["y", "invalid", "config"],
				["z", "not-mounted", undefined],
			],
		);
	});

	it("a boundary-invalid row stays invalid without a `blocked`, and a name no report names is untouched", () => {
		const out = applyCheckoutReports(
			[
				{ ...base, state: "invalid" },
				{ ...base, name: "other" },
			],
			[report({ name: "x", state: "invalid", reason: Option.some("invalid") })],
		);
		assert.deepStrictEqual(
			out.map((row) => [row.state, row.blocked]),
			[
				["invalid", undefined],
				["not-mounted", undefined],
			],
		);
	});

	it("a repository at a path the project does not have initialised is blocked as not-initialized, the state stays present", () => {
		const out = applyCheckoutReports(
			[{ ...base, state: "present" }],
			[report({ name: "x", reason: Option.some("not-initialized") })],
		);
		assert.deepStrictEqual(
			out.map((row) => [row.state, row.blocked]),
			[["present", "not-initialized"]],
		);
	});
});
