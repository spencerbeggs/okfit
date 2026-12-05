/**
 * @module-tag e2e
 */

// `okfit verify --all` and `--type` over a bundle set: one run of the one-bundle writer per bundle that accepts the
// user, a refused bundle skipped and reported, the highest exit code at the end, and the JSON of one bundle or several.

import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HOSTILE, isCleanLine } from "../utils/picker.js";
import type { Sandbox } from "./utils/fixtures.js";
import { removeSandbox, writeSeedInto } from "./utils/fixtures.js";
import { runOkfit } from "./utils/okfit.js";
import { TestPlatform } from "./utils/platform.js";
import { OWN_CONFIG, note, setProject } from "./utils/set.js";
import { ACTORS_REFUSE_ADA, REQUIRE_VERIFIED, twoBundles, verifyEnv, verifySandbox } from "./utils/verify-set.js";

const run = (sandbox: Sandbox, args: ReadonlyArray<string>, extra: Readonly<Record<string, string>> = {}) =>
	runOkfit(args, { cwd: sandbox.cwd, env: verifyEnv(sandbox, extra) }).pipe(Effect.provide(TestPlatform));

const read = (sandbox: Sandbox, file: string) => Effect.promise(() => readFile(join(sandbox.cwd, file), "utf8"));

/** Runs `body` over a sandbox of `seed`, removed afterwards. */
const within = <A, E, R>(
	seed: Parameters<typeof verifySandbox>[0],
	body: (sandbox: Sandbox) => Effect.Effect<A, E, R>,
) =>
	Effect.acquireUseRelease(
		Effect.promise(() => verifySandbox(seed)),
		body,
		(sandbox) => Effect.promise(() => removeSandbox(sandbox)),
	);

/** `text` as the body of a TOML basic string: every character outside plain ASCII letters and digits as a unicode escape. */
const tomlEscaped = (text: string): string =>
	[...text]
		.map((char) => {
			const code = char.codePointAt(0) ?? 0;
			return /[a-z0-9]/i.test(char)
				? char
				: `${String.fromCharCode(92)}${code > 0xffff ? "U" : "u"}${code.toString(16).padStart(code > 0xffff ? 8 : 4, "0")}`;
		})
		.join("");

const TEAM_REFUSES = { "team/okfit.toml": `${OWN_CONFIG}${REQUIRE_VERIFIED}${ACTORS_REFUSE_ADA}` };

describe("verify --all and --type over several bundles", () => {
	it.effect("verifies in every writable bundle and prints a heading per bundle, in set order", () =>
		within(twoBundles(), (sandbox) =>
			Effect.gen(function* () {
				const result = yield* run(sandbox, ["verify", "--all"]);
				assert.strictEqual(result.exitCode, 0, result.stderr);
				const headings = result.stdout.split("\n").filter((line) => line.startsWith("bundle "));
				assert.deepStrictEqual(headings, ["bundle okf (okf)", "bundle team (team)"]);
				assert.include(result.stdout, "verified same by human:ada at 2026-10-09T12:00:00Z");
				for (const file of ["okf/same.md", "okf/only-okf.md", "team/same.md", "team/only-team.md"]) {
					assert.include(yield* read(sandbox, file), "human:ada", file);
				}
			}),
		),
	);

	it.effect("--type narrows the batch in every bundle", () =>
		within(twoBundles({ "team/other.md": note().replace("type: Note", "type: Scrap") }), (sandbox) =>
			Effect.gen(function* () {
				const result = yield* run(sandbox, ["verify", "--type", "Note"]);
				assert.strictEqual(result.exitCode, 0, result.stderr);
				assert.include(yield* read(sandbox, "team/same.md"), "human:ada");
				assert.notInclude(yield* read(sandbox, "team/other.md"), "human:ada");
			}),
		),
	);

	it.effect(
		"a bundle whose [actors] refuses is skipped on stderr, its code is the exit, and the other is verified",
		() =>
			within(twoBundles(TEAM_REFUSES), (sandbox) =>
				Effect.gen(function* () {
					const before = yield* read(sandbox, "team/same.md");
					const result = yield* run(sandbox, ["verify", "--all"]);
					assert.strictEqual(result.exitCode, 3, result.stderr);
					assert.include(yield* read(sandbox, "okf/same.md"), "human:ada");
					assert.strictEqual(yield* read(sandbox, "team/same.md"), before);
					assert.include(result.stderr, "bundle team (team)  cannot verify: human:ada is not in [actors].humans");
					assert.notInclude(result.stdout, "cannot verify");
				}),
			),
	);

	it.effect("every bundle refuses: nothing is written, the lines print, the exit is the highest code", () =>
		within(
			twoBundles({
				...TEAM_REFUSES,
				"okfit.toml": `[bundle]\npath = "okf"\nprofile = "none"\n${REQUIRE_VERIFIED}${ACTORS_REFUSE_ADA}`,
			}),
			(sandbox) =>
				Effect.gen(function* () {
					const before = yield* Effect.all([read(sandbox, "okf/same.md"), read(sandbox, "team/same.md")]);
					const result = yield* run(sandbox, ["verify", "--all"]);
					assert.strictEqual(result.exitCode, 3, result.stderr);
					assert.include(result.stderr, "bundle okf (okf)  cannot verify:");
					assert.include(result.stderr, "bundle team (team)  cannot verify:");
					assert.deepStrictEqual(
						yield* Effect.all([read(sandbox, "okf/same.md"), read(sandbox, "team/same.md")]),
						before,
					);
				}),
		),
	);

	it.effect("--format json: several bundles print an array in set order, a refused one as a refused envelope", () =>
		within(twoBundles(TEAM_REFUSES), (sandbox) =>
			Effect.gen(function* () {
				const result = yield* run(sandbox, ["verify", "--all", "--format", "json"]);
				assert.strictEqual(result.exitCode, 3, result.stderr);
				const envelopes = JSON.parse(result.stdout) as ReadonlyArray<Record<string, unknown>>;
				assert.deepStrictEqual(
					envelopes.map((envelope) => envelope.bundle),
					["okf", "team"],
				);
				const [ok, refused] = envelopes;
				assert.strictEqual(ok?.verified_by, "human:ada");
				assert.strictEqual(ok?.exit_code, 0);
				assert.strictEqual(((ok?.concepts ?? []) as ReadonlyArray<unknown>).length, 2);
				assert.notProperty(refused ?? {}, "verified_by");
				assert.notProperty(refused ?? {}, "verified_at");
				assert.deepStrictEqual(Object.keys(refused?.refused ?? {}), ["reason", "message"]);
				assert.strictEqual((refused?.refused as { reason: string } | undefined)?.reason, "actor-not-allowed");
				assert.strictEqual(refused?.exit_code, 3);
			}),
		),
	);

	it.effect("--format json over one bundle is today's object, with no bundle key", () =>
		within(twoBundles(), (sandbox) =>
			Effect.gen(function* () {
				const result = yield* run(sandbox, ["verify", "--all", "--bundle", "okf", "--format", "json"]);
				assert.strictEqual(result.exitCode, 0, result.stderr);
				const envelope = JSON.parse(result.stdout) as Record<string, unknown>;
				assert.isFalse(Array.isArray(envelope));
				assert.notProperty(envelope, "bundle");
				assert.notProperty(envelope, "refused");
				assert.strictEqual(envelope.exit_code, 0);
				assert.deepStrictEqual(Object.keys(envelope), [
					"schema",
					"okfit_version",
					"engine_version",
					"distribution",
					"verified_by",
					"verified_at",
					"concepts",
					"skipped",
					"dry_run",
					"exit_code",
				]);
			}),
		),
	);

	it.effect("a read-only bundle is skipped with a note and the exit is 0; naming it is a refusal, exit 64", () =>
		within(
			{
				...setProject({ sharedAccess: "read" }),
				"okfit.toml": `${setProject({ sharedAccess: "read" })["okfit.toml"]}${REQUIRE_VERIFIED}`,
				"bundles/shared/kit/okfit.toml": `${OWN_CONFIG}${REQUIRE_VERIFIED}`,
			},
			(sandbox) =>
				Effect.gen(function* () {
					const kit = yield* read(sandbox, "bundles/shared/kit/x.md");
					const result = yield* run(sandbox, ["verify", "--all"]);
					assert.strictEqual(result.exitCode, 0, result.stderr);
					assert.include(result.stderr, 'note: skipped bundle "kit": read-only');
					assert.strictEqual(yield* read(sandbox, "bundles/shared/kit/x.md"), kit);
					assert.include(yield* read(sandbox, "okf/idea.md"), "human:ada");
					// The spec's table: a read-only bundle named with --bundle is refused, as today, exit 64.
					const named = yield* run(sandbox, ["verify", "--all", "--bundle", "kit"]);
					assert.strictEqual(named.exitCode, 64, named.stderr);
					assert.include(named.stderr, 'Bundle "kit" is read-only');
				}),
		),
	);

	it.effect("a mounted repository's own identity is the by written in its bundle, not the project's", () =>
		within(twoBundles(), (sandbox) =>
			Effect.gen(function* () {
				const team = join(sandbox.cwd, "team");
				yield* Effect.sync(() => {
					const git = (...args: ReadonlyArray<string>) =>
						execFileSync("git", [...args], { cwd: team, env: verifyEnv(sandbox), stdio: "pipe" });
					git("init", "-q");
					git("config", "okfit.actor", "human:grace");
				});
				const result = yield* run(sandbox, ["verify", "--all"]);
				assert.strictEqual(result.exitCode, 0, result.stderr);
				assert.include(yield* read(sandbox, "okf/same.md"), "by: human:ada");
				const written = yield* read(sandbox, "team/same.md");
				assert.include(written, "by: human:grace");
				assert.notInclude(written, "human:ada");
			}),
		),
	);

	it.effect("a hostile mounted bundle's path and identity reach the output on clean lines", () => {
		// A directory named with an escape sequence, a bidi override and a line break, and a repository whose own
		// okfit.actor carries the same: the heading, the refusal line and the JSON message all come from the bundle.
		// The config refuses a control character in a path, so the directory carries the rest of the hostile text.
		const inPath = [...HOSTILE].filter((char) => ![0x1b, 0x0a, 0x2028].includes(char.codePointAt(0) ?? 0)).join("");
		const dir = `vile${inPath}`;
		return within(
			{
				...twoBundles(),
				"okfit.local.toml": `[bundles.team]\npath = "team"\n\n[bundles.vile]\npath = "${tomlEscaped(dir)}"\n`,
			},
			(sandbox) =>
				Effect.gen(function* () {
					yield* Effect.promise(() =>
						writeSeedInto(sandbox.cwd, {
							[`${dir}/okfit.toml`]: `${OWN_CONFIG}${REQUIRE_VERIFIED}`,
							[`${dir}/index.md`]: "# Index\n",
							[`${dir}/a.md`]: note(),
						}),
					);
					yield* Effect.sync(() => {
						const git = (...args: ReadonlyArray<string>) =>
							execFileSync("git", [...args], { cwd: join(sandbox.cwd, dir), env: verifyEnv(sandbox), stdio: "pipe" });
						git("init", "-q");
						git("config", "okfit.actor", `human:${HOSTILE}`);
					});
					const human = yield* run(sandbox, ["verify", "--all"]);
					assert.strictEqual(human.exitCode, 3, human.stderr);
					for (const line of `${human.stdout}\n${human.stderr}`.split("\n")) {
						assert.isTrue(isCleanLine(line), JSON.stringify(line));
					}
					assert.include(human.stderr, "cannot verify:");
					// control: the hostile text did reach the line, cleaned (identity) and with its blanks turned into spaces (path)
					assert.include(human.stderr, "vileevil");
					assert.include(human.stderr, "human:evil");
					assert.notMatch(`${human.stdout}${human.stderr}`, /^forged/m);
					const json = yield* run(sandbox, ["verify", "--all", "--format", "json"]);
					const envelopes = JSON.parse(json.stdout) as ReadonlyArray<{
						readonly bundle: string;
						readonly refused?: { readonly message: string };
					}>;
					const vile = envelopes.find((envelope) => envelope.bundle === "vile");
					assert.isTrue(isCleanLine(vile?.refused?.message ?? "x\n"), JSON.stringify(vile));
				}),
		);
	});
});

describe("a run that cannot mount a picker, over several bundles", () => {
	it.effect("bare verify and stale --verify are exit 64 and write nothing", () =>
		within(twoBundles(), (sandbox) =>
			Effect.gen(function* () {
				const before = yield* Effect.all([read(sandbox, "okf/same.md"), read(sandbox, "team/same.md")]);
				for (const args of [["verify"], ["stale", "--verify"], ["verify", "--format", "json"]]) {
					const result = yield* run(sandbox, args);
					assert.strictEqual(result.exitCode, 64, `${args.join(" ")}: ${result.stderr}`);
				}
				assert.deepStrictEqual(
					yield* Effect.all([read(sandbox, "okf/same.md"), read(sandbox, "team/same.md")]),
					before,
				);
			}),
		),
	);
});
