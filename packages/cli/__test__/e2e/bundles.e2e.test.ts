/**
 * @module-tag e2e
 */

// `okfit bundles`, `bundles mount` and `bundles update` against the built bin, real git and `file://` remotes in
// temp directories outside the repository, under an isolated git environment: no network, no host git config.

import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "@effect/vitest";
import { BundlesEnvelope } from "@okfit/engine";
import { Effect, Schema } from "effect";
import { BundlesAddEnvelope } from "../../src/commands/bundles.js";
import { makeRemote } from "../utils/remotes.js";
import { snapshot } from "./utils/escape.js";
import type { Sandbox } from "./utils/fixtures.js";
import { makeSandbox } from "./utils/fixtures.js";
import { checkoutState, envelopeOf, git, makeGitTracer, run, touches } from "./utils/mounts.js";
import { OWN_CONFIG, note } from "./utils/set.js";

const ESC = String.fromCharCode(27);

/** A remote repository whose root config discovers one bundle named `bundle`. */
const remoteFiles = (bundle: string): Record<string, string> => ({
	"okfit.toml": '[bundle_set]\ndiscover = ["*/okfit.toml"]\n',
	[`${bundle}/okfit.toml`]: OWN_CONFIG,
	[`${bundle}/index.md`]: "# Index\n",
	[`${bundle}/a.md`]: note(),
});

interface Declared {
	readonly name: string;
	readonly url: string;
	readonly path: string;
	readonly kind: "submodule" | "clone" | "path";
	/** Declared in `okfit.local.toml` instead of `okfit.toml`. */
	readonly local?: boolean;
	readonly purpose?: string;
}

/**
 * The consumer: a committed repository with its own bundle `okf` and the checkouts `declared`; `okfit.local.toml`
 * (git-ignored, written after the commit) holds the local ones.
 */
const writeConsumer = async (sandbox: Sandbox, declared: ReadonlyArray<Declared>): Promise<void> => {
	const block = (checkout: Declared) => [
		`[checkouts.${checkout.name}]`,
		`repo = "acme/${checkout.name}"`,
		`url = "${checkout.url}"`,
		`path = "${checkout.path}"`,
		`kind = "${checkout.kind}"`,
		'access = "read-write"',
		...(checkout.purpose === undefined ? [] : [`purpose = "${checkout.purpose}"`]),
		"",
	];
	await mkdir(join(sandbox.cwd, "okf"), { recursive: true });
	await writeFile(join(sandbox.cwd, "okf", "index.md"), "# Index\n");
	await writeFile(join(sandbox.cwd, "okf", "idea.md"), note());
	await writeFile(join(sandbox.cwd, ".gitignore"), "okfit.local.toml\n");
	await writeFile(
		join(sandbox.cwd, "okfit.toml"),
		[
			'repo = "acme/app"',
			"",
			"[bundle]",
			'path = "okf"',
			'profile = "none"',
			"",
			...declared.filter((c) => c.local !== true).flatMap(block),
		].join("\n"),
	);
	git(sandbox.cwd, ["init", "-q", "-b", "main"]);
	git(sandbox.cwd, ["add", "-A"]);
	git(sandbox.cwd, ["commit", "-qm", "consumer"]);
	const local = declared.filter((c) => c.local === true);
	if (local.length > 0) await writeFile(join(sandbox.cwd, "okfit.local.toml"), local.flatMap(block).join("\n"));
};

const remotesDir = (sandbox: Sandbox) => join(dirname(sandbox.cwd), "remotes");

const sandboxOf = () => Effect.promise(() => makeSandbox("okfit-bundles-"));

/** Splits stdout into lines. */
const linesOf = (text: string): ReadonlyArray<string> => text.split("\n").filter((line) => line !== "");

describe("okfit bundles: a fresh consumer with a submodule and a local clone", () => {
	it.effect("lists both missing, mounts them, and leaves the consumer's index as git would", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const shared = yield* makeRemote(remotesDir(sandbox), remoteFiles("patterns"), { name: "shared" });
			const priv = yield* makeRemote(remotesDir(sandbox), remoteFiles("plan"), { name: "private" });
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [
					{ name: "shared", url: shared.url, path: "bundles/shared", kind: "submodule", purpose: "Shared patterns" },
					{ name: "private", url: priv.url, path: "private", kind: "clone", local: true },
				]),
			);
			const head = git(sandbox.cwd, ["rev-parse", "HEAD"]);

			const list = yield* run(sandbox, ["bundles"]);
			assert.strictEqual(list.exitCode, 0, list.stderr);
			assert.deepStrictEqual(linesOf(list.stdout), [
				"private  github.com/acme/private  private  clone  read-write  (local config)",
				"  missing",
				"shared  github.com/acme/shared  bundles/shared  submodule  read-write",
				"  missing",
				"  purpose: Shared patterns",
			]);
			// the list changed nothing
			assert.strictEqual(git(sandbox.cwd, ["status", "--porcelain"]), "");

			const mount = yield* run(sandbox, ["bundles", "mount"]);
			assert.strictEqual(mount.exitCode, 0, mount.stderr);
			assert.deepStrictEqual(linesOf(mount.stdout), [
				"cloned private",
				// a clone just made is current by construction, so no `as last fetched`
				"private  github.com/acme/private  private  clone  read-write  (local config)",
				"  present, up to date with origin/main",
				"  bundles: plan (present)",
				"mounted shared (added)",
				"shared  github.com/acme/shared  bundles/shared  submodule  read-write",
				"  present, up to date with origin/main, new pin staged, not committed",
				"  bundles: patterns (present)",
				"  purpose: Shared patterns",
			]);

			// validate sees the mounted bundles
			const validate = yield* run(sandbox, ["validate", "--format", "json"]);
			const bundles = (
				JSON.parse(validate.stdout) as { readonly bundles: ReadonlyArray<{ name: string; state: string }> }
			).bundles;
			assert.deepStrictEqual(bundles.map((b) => [b.name, b.state]).sort(), [
				["okf", "present"],
				["patterns", "present"],
				["plan", "present"],
			]);

			// the newly added submodule is staged (.gitmodules and the gitlink); the clone path is excluded; nothing committed
			assert.deepStrictEqual(linesOf(git(sandbox.cwd, ["status", "--porcelain"])), [
				"A  .gitmodules",
				"A  bundles/shared",
			]);
			assert.strictEqual(git(sandbox.cwd, ["rev-parse", "HEAD"]), head);
		}),
	);

	it.effect(
		"mount leaves the pin, --fetch says the pin is behind by 1, update stages the new gitlink and commits nothing",
		() =>
			Effect.gen(function* () {
				const sandbox = yield* sandboxOf();
				const shared = yield* makeRemote(remotesDir(sandbox), remoteFiles("patterns"), { name: "shared" });
				yield* Effect.promise(() =>
					writeConsumer(sandbox, [{ name: "shared", url: shared.url, path: "bundles/shared", kind: "submodule" }]),
				);
				assert.strictEqual((yield* run(sandbox, ["bundles", "mount"])).exitCode, 0);
				// the consumer commits what a person would: the submodule and its pin
				git(sandbox.cwd, ["commit", "-qm", "add shared"]);
				const pin = git(sandbox.cwd, ["rev-parse", "HEAD:bundles/shared"]);
				assert.strictEqual(pin, shared.seedHead);

				const next = yield* shared.push({ "patterns/b.md": note() }, "second");
				const consumerHead = git(sandbox.cwd, ["rev-parse", "HEAD"]);

				// mount never moves a submodule off its pinned commit
				const mounted = yield* run(sandbox, ["bundles", "mount"]);
				assert.strictEqual(mounted.exitCode, 0, mounted.stderr);
				assert.strictEqual(git(join(sandbox.cwd, "bundles", "shared"), ["rev-parse", "HEAD"]), pin);
				assert.strictEqual(git(sandbox.cwd, ["status", "--porcelain"]), "");

				// nothing fetched the submodule since the remote moved: the plain list is as last fetched, and says so
				const plain = yield* run(sandbox, ["bundles"]);
				assert.include(linesOf(plain.stdout), "  present, up to date with origin/main as last fetched");

				const fetched = yield* run(sandbox, ["bundles", "--fetch"]);
				assert.strictEqual(fetched.exitCode, 0, fetched.stderr);
				assert.include(linesOf(fetched.stdout), "  present, pinned commit is behind origin/main by 1");
				const asJson = envelopeOf(yield* run(sandbox, ["bundles", "--fetch", "--format", "json"]));
				assert.strictEqual(asJson.checkouts[0]?.git?.behind, 1);
				assert.deepStrictEqual(asJson.checkouts[0]?.git?.pin, { commit: pin, moved: false });

				const updated = yield* run(sandbox, ["bundles", "update"]);
				assert.strictEqual(updated.exitCode, 0, updated.stderr);
				assert.strictEqual(linesOf(updated.stdout)[0], "updated shared (pin moved; staged, not committed)");
				assert.include(
					linesOf(updated.stdout),
					"  present, up to date with origin/main, new pin staged, not committed",
				);
				// the staged pin shows in the list afterwards, with the counts as last fetched
				const after = yield* run(sandbox, ["bundles"]);
				assert.include(
					linesOf(after.stdout),
					"  present, up to date with origin/main as last fetched, new pin staged, not committed",
				);
				assert.strictEqual(git(join(sandbox.cwd, "bundles", "shared"), ["rev-parse", "HEAD"]), next);
				// the new gitlink is staged and nothing was committed
				assert.strictEqual(git(sandbox.cwd, ["rev-parse", ":bundles/shared"]), next);
				assert.strictEqual(git(sandbox.cwd, ["status", "--porcelain"]), "M  bundles/shared");
				assert.strictEqual(git(sandbox.cwd, ["rev-parse", "HEAD"]), consumerHead);
				assert.strictEqual(git(sandbox.cwd, ["log", "--format=%H"]).split("\n").length, 2);
			}),
	);

	it.effect(
		"--format json for the list, mount and update decodes through BundlesEnvelope with the right exit_code",
		() =>
			Effect.gen(function* () {
				const sandbox = yield* sandboxOf();
				const shared = yield* makeRemote(remotesDir(sandbox), remoteFiles("patterns"), { name: "shared" });
				yield* Effect.promise(() =>
					writeConsumer(sandbox, [{ name: "shared", url: shared.url, path: "bundles/shared", kind: "submodule" }]),
				);
				for (const [args, command] of [
					[["bundles"], "bundles"],
					[["bundles", "mount"], "bundles mount"],
					[["bundles", "update"], "bundles update"],
				] as const) {
					const result = yield* run(sandbox, [...args, "--format", "json"]);
					assert.strictEqual(result.exitCode, 0, `${command}: ${result.stderr}`);
					// the whole of stdout is one JSON line
					assert.strictEqual(result.stdout.trimEnd().split("\n").length, 1, command);
					const envelope = Schema.decodeUnknownSync(BundlesEnvelope)(JSON.parse(result.stdout));
					assert.strictEqual(envelope.command, command);
					assert.strictEqual(envelope.exit_code, 0);
					assert.strictEqual(envelope.project_root, sandbox.cwd);
					assert.deepStrictEqual(
						envelope.checkouts.map((c) => c.name),
						["shared"],
					);
				}
				// after the mount, each checkout's bundles and state are what is there now
				const after = envelopeOf(yield* run(sandbox, ["bundles", "update", "--format", "json"]));
				assert.deepStrictEqual(after.checkouts[0]?.bundles, [{ name: "patterns", state: "present" }]);
				assert.strictEqual(after.checkouts[0]?.state, "present");
				assert.strictEqual(after.checkouts[0]?.action, "unchanged");
			}),
	);
});

describe("okfit bundles update: local work is never discarded", () => {
	it.effect("a dirty clone and an ahead clone are skipped with their reason and stay byte-identical", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const dirty = yield* makeRemote(remotesDir(sandbox), remoteFiles("dirty"), { name: "dirty" });
			const ahead = yield* makeRemote(remotesDir(sandbox), remoteFiles("ahead"), { name: "ahead" });
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [
					{ name: "dirty", url: dirty.url, path: "co/dirty", kind: "clone" },
					{ name: "ahead", url: ahead.url, path: "co/ahead", kind: "clone" },
				]),
			);
			assert.strictEqual((yield* run(sandbox, ["bundles", "mount"])).exitCode, 0);
			const dirtyDir = join(sandbox.cwd, "co", "dirty");
			const aheadDir = join(sandbox.cwd, "co", "ahead");
			yield* Effect.promise(() => writeFile(join(dirtyDir, "dirty", "a.md"), note("title_extra: x\n")));
			git(aheadDir, ["config", "user.name", "T"]);
			git(aheadDir, ["config", "user.email", "t@example.com"]);
			yield* Effect.promise(() => writeFile(join(aheadDir, "ahead", "local.md"), note()));
			git(aheadDir, ["add", "-A"]);
			git(aheadDir, ["commit", "-qm", "local"]);
			// the remote moved for the dirty one, so a fast-forward would be possible were it clean
			yield* dirty.push({ "dirty/new.md": note() }, "second");

			const before = {
				dirty: yield* Effect.promise(() => checkoutState(dirtyDir)),
				ahead: yield* Effect.promise(() => checkoutState(aheadDir)),
			};
			const updated = yield* run(sandbox, ["bundles", "update"]);
			assert.strictEqual(updated.exitCode, 0, updated.stderr);
			const lines = linesOf(updated.stdout);
			assert.include(lines, "skipped ahead: local commits the remote does not have");
			const skipDirty = lines.find((line) => line.startsWith("skipped dirty:"));
			assert.isDefined(skipDirty);
			assert.include(skipDirty, "uncommitted changes");
			assert.include(skipDirty, "dirty/a.md");
			assert.include(lines, "  present, up to date with origin/main as last fetched, uncommitted changes: dirty/a.md");
			// ahead is only known after the fetch `update` ran before it skipped, so its count is current; the dirty one was
			// skipped before any fetch, so its count is as last fetched
			assert.include(lines, "  present, 1 ahead of origin/main");

			assert.deepStrictEqual(yield* Effect.promise(() => checkoutState(dirtyDir)), before.dirty);
			assert.deepStrictEqual(yield* Effect.promise(() => checkoutState(aheadDir)), before.ahead);

			const asJson = envelopeOf(yield* run(sandbox, ["bundles", "update", "--format", "json"]));
			assert.strictEqual(asJson.exit_code, 0);
			assert.deepStrictEqual(
				asJson.checkouts.map((c) => [c.name, c.action, c.reason]),
				[
					["dirty", "skipped", "dirty"],
					["ahead", "skipped", "ahead"],
				],
			);
		}),
	);
});

describe("okfit bundles mount: a remote that is gone", () => {
	it.effect("exits 0 with `unavailable` and still mounts the other checkout", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const gone = yield* makeRemote(remotesDir(sandbox), remoteFiles("gone"), { name: "gone" });
			const ok = yield* makeRemote(remotesDir(sandbox), remoteFiles("ok"), { name: "ok" });
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [
					{ name: "gone", url: gone.url, path: "co/gone", kind: "clone" },
					{ name: "ok", url: ok.url, path: "co/ok", kind: "clone" },
				]),
			);
			yield* Effect.promise(() => rm(gone.path, { recursive: true, force: true }));

			const mount = yield* run(sandbox, ["bundles", "mount"]);
			assert.strictEqual(mount.exitCode, 0, mount.stderr);
			const lines = linesOf(mount.stdout);
			assert.isTrue(
				lines.some((line) => line.startsWith("unavailable gone: ")),
				mount.stdout,
			);
			assert.include(lines, "cloned ok");
			assert.include(lines, "  unavailable");
			assert.strictEqual(lines.filter((line) => line.includes("fatal:")).length, 1, "git's line once");
			assert.strictEqual(git(join(sandbox.cwd, "co", "ok"), ["rev-parse", "--is-inside-work-tree"]), "true");

			const asJson = envelopeOf(yield* run(sandbox, ["bundles", "mount", "--format", "json"]));
			assert.strictEqual(asJson.exit_code, 0);
			assert.deepStrictEqual(
				asJson.checkouts.map((c) => [c.name, c.state]),
				[
					["gone", "unavailable"],
					["ok", "present"],
				],
			);
			assert.strictEqual(asJson.checkouts[0]?.action, "unavailable");
		}),
	);
});

describe("okfit bundles: names and exit codes", () => {
	it.effect("an unknown name is exit 64 and lists the declared names, in text and in JSON", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const a = yield* makeRemote(remotesDir(sandbox), remoteFiles("a"), { name: "a" });
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [
					{ name: "alpha", url: a.url, path: "co/alpha", kind: "clone" },
					{ name: "beta", url: a.url, path: "co/beta", kind: "clone" },
				]),
			);
			for (const args of [
				["bundles", "nope"],
				["bundles", "mount", "nope"],
				["bundles", "update", "alpha", "nope"],
			]) {
				const text = yield* run(sandbox, args);
				assert.strictEqual(text.exitCode, 64, args.join(" "));
				assert.strictEqual(text.stdout, "", args.join(" "));
				assert.include(text.stderr, 'error: unknown checkout "nope"; declared: alpha, beta');
				const json = yield* run(sandbox, [...args, "--format", "json"]);
				assert.strictEqual(json.exitCode, 64, args.join(" "));
				const envelope = JSON.parse(json.stdout) as { exit_code: number; error: { tag: string; message: string } };
				assert.strictEqual(envelope.exit_code, 64);
				assert.strictEqual(envelope.error.tag, "UnknownCheckoutError");
				assert.include(envelope.error.message, "declared: alpha, beta");
			}
			// nothing was cloned by the refused request
			const status = yield* run(sandbox, ["bundles", "--format", "json"]);
			assert.deepStrictEqual(
				envelopeOf(status).checkouts.map((c) => c.state),
				["missing", "missing"],
			);
		}),
	);

	it.effect(
		"a submodule outside the project is a config error (64) for mount, and a named invalid row (64) for the list",
		() =>
			Effect.gen(function* () {
				const sandbox = yield* sandboxOf();
				const a = yield* makeRemote(remotesDir(sandbox), remoteFiles("a"), { name: "a" });
				yield* Effect.promise(() =>
					writeConsumer(sandbox, [
						{ name: "outer", url: a.url, path: "../outer-sub", kind: "submodule" },
						{ name: "fine", url: a.url, path: "co/fine", kind: "clone" },
					]),
				);
				const mount = yield* run(sandbox, ["bundles", "mount", "outer"]);
				assert.strictEqual(mount.exitCode, 64, mount.stderr);
				assert.include(mount.stderr, "outside the project root");
				const json = yield* run(sandbox, ["bundles", "mount", "outer", "--format", "json"]);
				assert.strictEqual(json.exitCode, 64);
				assert.strictEqual((JSON.parse(json.stdout) as { exit_code: number }).exit_code, 64);
				// the checkout that was not named is not blocked by the one that is misconfigured
				const fine = yield* run(sandbox, ["bundles", "mount", "fine"]);
				assert.strictEqual(fine.exitCode, 0, fine.stderr);

				// the list reports the row instead; naming an invalid checkout is exit 1, naming none is 0
				const all = yield* run(sandbox, ["bundles"]);
				assert.strictEqual(all.exitCode, 0, all.stderr);
				assert.isTrue(
					linesOf(all.stdout).some((line) => line.startsWith("  invalid: ")),
					all.stdout,
				);
				const named = yield* run(sandbox, ["bundles", "outer"]);
				assert.strictEqual(named.exitCode, 64, named.stderr);
				assert.include(
					linesOf(named.stderr),
					"error: 1 checkout(s) cannot be used as declared: outer; fix the config (see the invalid rows above)",
				);
				const namedJson = yield* run(sandbox, ["bundles", "outer", "--format", "json"]);
				assert.strictEqual(namedJson.exitCode, 64);
				const envelope = envelopeOf(namedJson);
				assert.strictEqual(envelope.exit_code, 64);
				assert.strictEqual(envelope.checkouts[0]?.state, "invalid");
				assert.strictEqual(envelope.checkouts[0]?.reason, "config");
			}),
	);
});

describe("okfit bundles: a checkout named like a subcommand", () => {
	it.effect("is addressed after `--`; without it the word is the subcommand", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const remote = yield* makeRemote(remotesDir(sandbox), remoteFiles("mine"), { name: "mount" });
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [{ name: "mount", url: remote.url, path: "co/mount", kind: "clone" }]),
			);
			const listed = yield* run(sandbox, ["bundles", "--", "mount"]);
			assert.strictEqual(listed.exitCode, 0, listed.stderr);
			assert.deepStrictEqual(linesOf(listed.stdout), [
				"mount  github.com/acme/mount  co/mount  clone  read-write",
				"  missing",
			]);
			// the subcommand: it mounts, and prints an outcome line the list never does
			const mounted = yield* run(sandbox, ["bundles", "mount"]);
			assert.strictEqual(mounted.exitCode, 0, mounted.stderr);
			assert.strictEqual(linesOf(mounted.stdout)[0], "cloned mount");
			// and after `--` the subcommand can still name it
			const named = yield* run(sandbox, ["bundles", "update", "--", "mount"]);
			assert.strictEqual(named.exitCode, 0, named.stderr);
			assert.strictEqual(linesOf(named.stdout)[0], "unchanged mount");
		}),
	);
});

describe("okfit bundles: text from a mounted repository", () => {
	it.effect("a file name with a line break or an escape sequence never forges a line or reaches the terminal", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const evilName = "evil\nfake line.md";
			const colourName = `${ESC}[31mred${ESC}[0m.md`;
			const remote = yield* makeRemote(
				remotesDir(sandbox),
				{ ...remoteFiles("hostile"), [evilName]: "x\n", [colourName]: "y\n" },
				{ name: "hostile" },
			);
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [{ name: "hostile", url: remote.url, path: "co/hostile", kind: "clone" }]),
			);
			assert.strictEqual((yield* run(sandbox, ["bundles", "mount"])).exitCode, 0);
			const dir = join(sandbox.cwd, "co", "hostile");
			yield* Effect.promise(() => writeFile(join(dir, evilName), "changed\n"));
			yield* Effect.promise(() => writeFile(join(dir, colourName), "changed\n"));

			for (const args of [["bundles"], ["bundles", "update"], ["bundles", "mount"]]) {
				const result = yield* run(sandbox, args);
				assert.strictEqual(result.exitCode, 0, `${args.join(" ")}: ${result.stderr}`);
				assert.notInclude(result.stdout, ESC, args.join(" "));
				assert.notInclude(result.stderr, ESC, args.join(" "));
				// no line is the forged one, and the names are on the lines that report them
				for (const line of linesOf(result.stdout)) assert.isFalse(line.startsWith("fake line"), line);
				assert.isTrue(
					linesOf(result.stdout).some((line) => line.includes("evil fake line.md")),
					`${args.join(" ")}: ${result.stdout}`,
				);
				assert.isTrue(linesOf(result.stdout).some((line) => line.includes("red.md")));
			}

			// JSON carries them JSON-escaped, on one line
			const json = yield* run(sandbox, ["bundles", "update", "--format", "json"]);
			assert.notInclude(json.stdout, ESC);
			assert.strictEqual(json.stdout.trimEnd().split("\n").length, 1);
			assert.include(json.stdout, "evil\\nfake line.md");
			assert.include(json.stdout, "\\u001b[31mred");
			const envelope = envelopeOf(json);
			assert.deepStrictEqual(envelope.checkouts[0]?.git?.dirty_paths?.slice().sort(), [colourName, evilName].sort());
		}),
	);
});

describe("okfit bundles: no checkouts", () => {
	it.effect("a project with one bundle and no checkouts prints `no checkouts declared`, exits 0 and runs no git", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			yield* Effect.promise(() => writeConsumer(sandbox, []));
			for (const args of [["bundles"], ["bundles", "--fetch"], ["bundles", "mount"], ["bundles", "update"]]) {
				const result = yield* run(sandbox, args);
				assert.strictEqual(result.exitCode, 0, `${args.join(" ")}: ${result.stderr}`);
				assert.strictEqual(result.stdout, "no checkouts declared\n");
				const json = envelopeOf(yield* run(sandbox, [...args, "--format", "json"]));
				assert.deepStrictEqual(json.checkouts, []);
				assert.strictEqual(json.exit_code, 0);
			}
		}),
	);

	it.effect("a config with no bundle of its own (a knowledge repository's root) works the same", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			yield* Effect.promise(() =>
				writeFile(
					join(sandbox.cwd, "okfit.toml"),
					'repo = "acme/knowledge"\n\n[bundle_set]\ndiscover = ["*/okfit.toml"]\n',
				),
			);
			git(sandbox.cwd, ["init", "-q", "-b", "main"]);
			const result = yield* run(sandbox, ["bundles"]);
			assert.strictEqual(result.exitCode, 0, result.stderr);
			assert.strictEqual(result.stdout, "no checkouts declared\n");
		}),
	);

	it.effect("a project's own checkout-less state is not touched by a named request", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			yield* Effect.promise(() => writeConsumer(sandbox, []));
			const result = yield* run(sandbox, ["bundles", "mount", "x"]);
			assert.strictEqual(result.exitCode, 64);
			assert.include(result.stderr, 'unknown checkout "x"; declared: none');
		}),
	);
});

describe("okfit bundles: the checkout boundary", () => {
	/**
	 * `outer` is a directory of the project; `inner` is declared at `bundles/outer/inner`, a path through a link stored in
	 * `outer` (or, for the control, a real repository there). `outside` is a committed repository beside the project.
	 */
	const layout = (kind: "link" | "directory") =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const outside = join(dirname(sandbox.cwd), "outside");
			const innerPath = join(sandbox.cwd, "bundles", "outer", "inner");
			yield* Effect.promise(async () => {
				await mkdir(join(sandbox.cwd, "bundles", "outer"), { recursive: true });
				await writeFile(join(sandbox.cwd, "bundles", "outer", "README.md"), "# outer\n");
				const target = kind === "link" ? outside : innerPath;
				await mkdir(target, { recursive: true });
				await writeFile(join(target, "leak.md"), "SECRET\n");
				git(target, ["init", "-q", "-b", "main"]);
				git(target, ["add", "-A"]);
				git(target, ["commit", "-qm", "seed"]);
				if (kind === "link") await symlink("../../../outside", innerPath);
			});
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [
					{ name: "outer", url: "file:///nowhere/outer.git", path: "bundles/outer", kind: "path" },
					{ name: "inner", url: "file:///nowhere/inner.git", path: "bundles/outer/inner", kind: "path" },
				]),
			);
			return { sandbox, outside, innerPath };
		});

	const commands = [["bundles"], ["bundles", "--fetch"], ["bundles", "mount"], ["bundles", "update"]] as const;

	it.effect("positive control: with a real directory in place of the link, git runs there", () =>
		Effect.gen(function* () {
			const { sandbox, innerPath } = yield* layout("directory");
			const tracer = yield* Effect.promise(() => makeGitTracer(dirname(sandbox.cwd)));
			for (const args of commands) {
				const { result, spawns } = yield* tracer.traced(sandbox, args);
				assert.strictEqual(result.exitCode, 0, `${args.join(" ")}: ${result.stderr}`);
				assert.isTrue(touches(spawns, innerPath), `${args.join(" ")}: git never ran in the inner checkout`);
			}
		}),
	);

	it.effect(
		"a checkout whose path goes through a link out of another checkout: no git runs there, the outside is untouched",
		() =>
			Effect.gen(function* () {
				const { sandbox, outside, innerPath } = yield* layout("link");
				const tracer = yield* Effect.promise(() => makeGitTracer(dirname(sandbox.cwd)));
				const before = yield* Effect.promise(() => snapshot(outside));
				const beforeHead = git(outside, ["rev-parse", "HEAD"]);
				for (const args of commands) {
					const { result, spawns } = yield* tracer.traced(sandbox, args);
					const what = args.join(" ");
					// the list reports the invalid row (0); a write over it fails the run after the rest (64)
					assert.strictEqual(
						result.exitCode,
						args[1] === "mount" || args[1] === "update" ? 64 : 0,
						`${what}: ${result.stderr}`,
					);
					// the trace sees the project's own git (so the hook works), and none of it touches the link or the outside
					assert.isTrue(spawns.length > 0, `${what}: the tracer saw no git at all`);
					assert.isFalse(touches(spawns, outside), `${what}: git ran in or was handed the outside directory`);
					assert.isFalse(touches(spawns, innerPath), `${what}: git ran in or was handed the link`);
					assert.notInclude(result.stdout, "SECRET");
					assert.isTrue(
						linesOf(result.stdout).some((line) => line.startsWith("  invalid: ")),
						`${what}: ${result.stdout}`,
					);
				}
				assert.deepStrictEqual(yield* Effect.promise(() => snapshot(outside)), before);
				assert.strictEqual(git(outside, ["rev-parse", "HEAD"]), beforeHead);
				// naming the invalid checkout to a write is a config error (64, was 1) and still runs nothing there
				const { result, spawns } = yield* tracer.traced(sandbox, ["bundles", "mount", "inner"]);
				assert.strictEqual(result.exitCode, 64, result.stderr);
				assert.isFalse(touches(spawns, outside));
				assert.isFalse(touches(spawns, innerPath));
			}),
	);
	// The managed case: `inner` is a kind = "clone" checkout with a real, reachable remote, so a `mount` or an `update` that
	// followed the link would clone, fetch or fast-forward INSIDE the outside repository. The PATH wrapper sees only the git
	// processes okfit starts itself (not git's own helpers), so the byte-identical snapshot of the outside directory, taken
	// before and after EACH command, is the stronger evidence; the trace says which process would have done it.
	const managed = (kind: "link" | "directory") =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const remote = yield* makeRemote(remotesDir(sandbox), remoteFiles("inner"), { name: "inner" });
			const outside = join(dirname(sandbox.cwd), "outside");
			// a real directory cannot sit inside the unmanaged `outer` (a managed checkout inside another checkout is a
			// config error), so the control declares the same managed clone at an ordinary path of its own
			const innerPath = join(sandbox.cwd, "bundles", kind === "link" ? join("outer", "inner") : "inner");
			yield* Effect.promise(async () => {
				await mkdir(join(sandbox.cwd, "bundles", "outer"), { recursive: true });
				await writeFile(join(sandbox.cwd, "bundles", "outer", "README.md"), "# outer\n");
				// the repository the link reaches, or (control) the clone itself: a work tree with a `.git/config` of its own
				git(dirname(sandbox.cwd), ["clone", "-q", remote.url, kind === "link" ? outside : innerPath]);
				if (kind === "link") await symlink("../../../outside", innerPath);
			});
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [
					{ name: "outer", url: "file:///nowhere/outer.git", path: "bundles/outer", kind: "path" },
					{
						name: "inner",
						url: remote.url,
						path: `bundles/${kind === "link" ? "outer/inner" : "inner"}`,
						kind: "clone",
					},
				]),
			);
			return { sandbox, outside, innerPath, remote };
		});

	const managedCommands = [
		["bundles"],
		["bundles", "--fetch"],
		["bundles", "mount"],
		["bundles", "update"],
		["bundles", "mount", "inner"],
	] as const;

	it.effect("positive control (managed clone): git runs in a real directory for every command", () =>
		Effect.gen(function* () {
			const { sandbox, innerPath, remote } = yield* managed("directory");
			yield* remote.push({ "inner/b.md": note() }, "more");
			const tracer = yield* Effect.promise(() => makeGitTracer(dirname(sandbox.cwd)));
			for (const args of managedCommands) {
				const { result, spawns } = yield* tracer.traced(sandbox, args);
				assert.strictEqual(result.exitCode, 0, `${args.join(" ")}: ${result.stderr}`);
				assert.isTrue(touches(spawns, innerPath), `${args.join(" ")}: git never ran in the inner clone`);
			}
			// and the writes really did happen there: mount and update fetched and fast-forwarded it
			assert.strictEqual(git(innerPath, ["rev-parse", "HEAD"]), yield* remote.head());
		}),
	);

	it.effect(
		"a managed clone whose path goes through a link out of another checkout: nothing runs there, nothing changes",
		() =>
			Effect.gen(function* () {
				const { sandbox, outside, innerPath, remote } = yield* managed("link");
				// the remote has a commit the outside repository lacks, so a fetch or fast-forward there would change it
				yield* remote.push({ "inner/b.md": note() }, "more");
				const tracer = yield* Effect.promise(() => makeGitTracer(dirname(sandbox.cwd)));
				for (const args of managedCommands) {
					const what = args.join(" ");
					const before = yield* Effect.promise(() => snapshot(outside));
					const { result, spawns } = yield* tracer.traced(sandbox, args);
					const named = args.at(-1) === "inner";
					// a write over the invalid row (named or not) is 64; the list reports it and stays 0
					assert.strictEqual(
						result.exitCode,
						args[1] === "mount" || args[1] === "update" ? 64 : 0,
						`${what}: ${result.stderr}`,
					);
					// naming only the invalid checkout asks git nothing at all; the others see the project's own git
					if (!named) assert.isTrue(spawns.length > 0, `${what}: the tracer saw no git at all`);
					assert.isFalse(touches(spawns, outside), `${what}: git ran in or was handed the outside directory`);
					assert.isFalse(touches(spawns, innerPath), `${what}: git ran in or was handed the link`);
					assert.isTrue(
						linesOf(result.stdout).some((line) => line.startsWith("  invalid: ")),
						`${what}: ${result.stdout}`,
					);
					// the outside directory, `.git/config` and all, is byte-identical after this command
					assert.deepStrictEqual(yield* Effect.promise(() => snapshot(outside)), before, what);
				}
				assert.notStrictEqual(git(outside, ["rev-parse", "HEAD"]), yield* remote.head());
			}),
	);
});

// ---------------------------------------------------------------------------------------------------------------------
// okfit bundles add
// ---------------------------------------------------------------------------------------------------------------------

/** The project's files and bytes with `.git` left out: what "nothing was written" means for a refused add. */
const projectBytes = async (sandbox: Sandbox): Promise<Record<string, string>> =>
	Object.fromEntries(
		Object.entries(await snapshot(sandbox.cwd)).filter(([key]) => key !== ".git/" && !key.startsWith(".git/")),
	);

describe("okfit bundles add", () => {
	const consumer = (sandbox: Sandbox) => Effect.promise(() => writeConsumer(sandbox, []));
	const remote = (sandbox: Sandbox, bundle = "patterns") =>
		makeRemote(remotesDir(sandbox), remoteFiles(bundle), { name: "shared" });

	it.effect(
		"declares a submodule in the project config (rest byte-identical), mounts it, and validate sees the bundle",
		() =>
			Effect.gen(function* () {
				const sandbox = yield* sandboxOf();
				const shared = yield* remote(sandbox);
				yield* consumer(sandbox);
				const before = yield* Effect.promise(() => readFile(join(sandbox.cwd, "okfit.toml"), "utf8"));
				const head = git(sandbox.cwd, ["rev-parse", "HEAD"]);

				const added = yield* run(sandbox, [
					"bundles",
					"add",
					"acme/shared",
					"--url",
					shared.url,
					"--bundles",
					"patterns",
				]);
				assert.strictEqual(added.exitCode, 0, added.stderr);
				const lines = linesOf(added.stdout);
				assert.strictEqual(lines[0], "added checkout shared to okfit.toml");
				assert.strictEqual(lines[1], "mounted shared (added)");
				assert.include(lines, "  bundles: patterns (present)");

				const after = yield* Effect.promise(() => readFile(join(sandbox.cwd, "okfit.toml"), "utf8"));
				assert.strictEqual(
					after,
					`${before}\n[checkouts.shared]\nrepo = "acme/shared"\nurl = "${shared.url}"\npath = "bundles/shared"\nkind = "submodule"\nbundles = ["patterns"]\n`,
				);
				assert.strictEqual(git(sandbox.cwd, ["rev-parse", "HEAD"]), head);
				assert.deepStrictEqual(linesOf(git(sandbox.cwd, ["status", "--porcelain"])), [
					"A  .gitmodules",
					"A  bundles/shared",
					" M okfit.toml",
				]);
				const validate = yield* run(sandbox, ["validate", "--format", "json"]);
				assert.strictEqual(validate.exitCode, 0, validate.stderr);
				const names = (
					JSON.parse(validate.stdout) as { readonly bundles: ReadonlyArray<{ name: string }> }
				).bundles.map((b) => b.name);
				assert.include(names, "patterns");
			}),
	);

	it.effect(
		"--local creates the local file with only the table as a clone, git-ignores it, and changes nothing tracked",
		() =>
			Effect.gen(function* () {
				const sandbox = yield* sandboxOf();
				const shared = yield* remote(sandbox);
				yield* consumer(sandbox);
				// The consumer ignores okfit.local.toml already; take that away so the add has to create the ignore.
				git(sandbox.cwd, ["rm", "-q", ".gitignore"]);
				git(sandbox.cwd, ["commit", "-qm", "no ignore"]);
				const head = git(sandbox.cwd, ["rev-parse", "HEAD"]);
				const project = yield* Effect.promise(() => readFile(join(sandbox.cwd, "okfit.toml"), "utf8"));

				const added = yield* run(sandbox, ["bundles", "add", "acme/shared", "--url", shared.url, "--local"]);
				assert.strictEqual(added.exitCode, 0, added.stderr);
				assert.include(linesOf(added.stdout), "added checkout shared to okfit.local.toml");
				assert.include(linesOf(added.stdout), "cloned shared");
				assert.strictEqual(
					yield* Effect.promise(() => readFile(join(sandbox.cwd, "okfit.local.toml"), "utf8")),
					`[checkouts.shared]\nrepo = "acme/shared"\nurl = "${shared.url}"\npath = "bundles/shared"\nkind = "clone"\n`,
				);
				assert.strictEqual(yield* Effect.promise(() => readFile(join(sandbox.cwd, "okfit.toml"), "utf8")), project);
				// a clone, not a submodule; the local file is ignored; the only new thing git sees is the .gitignore it created
				assert.strictEqual(git(join(sandbox.cwd, "bundles", "shared"), ["rev-parse", "--is-inside-work-tree"]), "true");
				assert.deepStrictEqual(linesOf(git(sandbox.cwd, ["status", "--porcelain"])), ["?? .gitignore"]);
				assert.include(
					yield* Effect.promise(() => readFile(join(sandbox.cwd, ".gitignore"), "utf8")),
					"/okfit.local.toml",
				);
				assert.strictEqual(git(sandbox.cwd, ["rev-parse", "HEAD"]), head);
			}),
	);

	it.effect("--local warns, and still writes, when git tracks the local file", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const shared = yield* remote(sandbox);
			yield* consumer(sandbox);
			yield* Effect.promise(() => writeFile(join(sandbox.cwd, "okfit.local.toml"), "# mine\n"));
			git(sandbox.cwd, ["add", "-f", "okfit.local.toml"]);
			git(sandbox.cwd, ["commit", "-qm", "track local"]);
			const added = yield* run(sandbox, [
				"bundles",
				"add",
				"acme/shared",
				"--url",
				shared.url,
				"--local",
				"--no-mount",
			]);
			assert.strictEqual(added.exitCode, 0, added.stderr);
			assert.include(added.stderr, "okfit.local.toml is tracked by git");
			assert.include(
				yield* Effect.promise(() => readFile(join(sandbox.cwd, "okfit.local.toml"), "utf8")),
				"# mine\n\n[checkouts.shared]",
			);
		}),
	);

	it.effect("every refusal is exit 64 and leaves the whole project directory byte-identical", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const shared = yield* remote(sandbox);
			const other = yield* makeRemote(remotesDir(sandbox), remoteFiles("other"), { name: "other" });
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [
					{ name: "taken", url: other.url, path: "bundles/taken", kind: "submodule" },
					{ name: "mine", url: other.url, path: "mine", kind: "clone", local: true },
				]),
			);
			const before = yield* Effect.promise(() => projectBytes(sandbox));
			const head = git(sandbox.cwd, ["rev-parse", "HEAD"]);
			const cases: ReadonlyArray<readonly [string, ReadonlyArray<string>, string]> = [
				["a name in the project file", ["acme/taken", "--url", shared.url], "already declared in the project config"],
				["a name in the local file", ["acme/mine", "--url", shared.url], "already declared in the local config"],
				["a name in the local file, added as local", ["acme/mine", "--url", shared.url, "--local"], "already declared"],
				[
					"--local with a submodule",
					["acme/shared", "--url", shared.url, "--local", "--kind", "submodule"],
					"local config",
				],
				["a reserved name", ["acme/shared", "--name", "mount", "--url", shared.url], "subcommand"],
				["a reserved name, update", ["acme/update", "--url", shared.url], "subcommand"],
				["a reserved name, submit", ["acme/submit", "--url", shared.url], "subcommand"],
				["a reserved name, settle", ["acme/settle", "--url", shared.url], "subcommand"],
				["a name that fails the pattern", ["acme/My.Repo", "--url", shared.url], "--name"],
				["a one-letter name", ["acme/x", "--url", shared.url], "--name"],
				["a path with no identity", ["./some/where", "--url", shared.url], "names no repository"],
				["a file URL with no identity", ["file:///srv/shared.git"], "names no repository"],
				["a path under .git", ["acme/shared", "--path", ".git/x", "--url", shared.url], ".git"],
				[
					"a path inside another checkout",
					["acme/shared", "--path", "bundles/taken/in", "--url", shared.url],
					"inside checkout",
				],
				[
					"a path inside the project's own bundle",
					["acme/shared", "--path", "okf/in", "--url", shared.url],
					"inside bundle",
				],
				[
					"a clone that is the project root",
					["acme/shared", "--kind", "clone", "--path", ".", "--url", shared.url],
					"project root",
				],
				["a bad branch", ["acme/shared", "--branch", "a b", "--url", shared.url], "branch"],
				["a bad bundle name", ["acme/shared", "--bundles", "ok,Bad Name", "--url", shared.url], "Bad Name"],
			];
			for (const [what, args, text] of cases) {
				const result = yield* run(sandbox, ["bundles", "add", ...args]);
				assert.strictEqual(result.exitCode, 64, `${what}: ${result.stdout}${result.stderr}`);
				assert.include(`${result.stdout}${result.stderr}`, text, what);
				assert.deepStrictEqual(yield* Effect.promise(() => projectBytes(sandbox)), before, what);
				assert.strictEqual(git(sandbox.cwd, ["rev-parse", "HEAD"]), head, what);
			}
		}),
	);

	it.effect("--no-mount writes the table and mounts nothing", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const shared = yield* remote(sandbox);
			yield* consumer(sandbox);
			const added = yield* run(sandbox, ["bundles", "add", "acme/shared", "--url", shared.url, "--no-mount"]);
			assert.strictEqual(added.exitCode, 0, added.stderr);
			assert.deepStrictEqual(linesOf(added.stdout), ["added checkout shared to okfit.toml"]);
			assert.include(
				yield* Effect.promise(() => readFile(join(sandbox.cwd, "okfit.toml"), "utf8")),
				"[checkouts.shared]",
			);
			const list = yield* run(sandbox, ["bundles"]);
			assert.include(linesOf(list.stdout), "  missing");
			assert.strictEqual(git(sandbox.cwd, ["status", "--porcelain"]), " M okfit.toml");
		}),
	);

	it.effect("an unreachable remote still writes the table, reports unavailable, exits 0 and says how to retry", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const shared = yield* remote(sandbox);
			yield* consumer(sandbox);
			yield* Effect.promise(() => rm(fileURLToPath(shared.fileUrl), { recursive: true, force: true }));
			const added = yield* run(sandbox, ["bundles", "add", "acme/shared", "--url", shared.url]);
			assert.strictEqual(added.exitCode, 0, `${added.stdout}${added.stderr}`);
			const lines = linesOf(added.stdout);
			assert.strictEqual(lines[0], "added checkout shared to okfit.toml");
			assert.isTrue(
				lines.some((line) => line.startsWith("unavailable shared")),
				added.stdout,
			);
			assert.strictEqual(
				lines.at(-1),
				"the checkout is declared; run okfit bundles mount shared when the repository is reachable",
			);
			assert.include(
				yield* Effect.promise(() => readFile(join(sandbox.cwd, "okfit.toml"), "utf8")),
				"[checkouts.shared]",
			);
		}),
	);

	it.effect(
		"a skipped mount says the declaration stands and the checkout was not changed, not `mount when reachable`",
		() =>
			Effect.gen(function* () {
				const sandbox = yield* sandboxOf();
				const shared = yield* remote(sandbox);
				yield* consumer(sandbox);
				const at = join(sandbox.cwd, "co", "shared");
				git(sandbox.cwd, ["clone", "-q", shared.url, at]);
				yield* Effect.promise(() => writeFile(join(at, "mine.md"), "uncommitted\n"));
				const added = yield* run(sandbox, [
					"bundles",
					"add",
					"acme/shared",
					"--url",
					shared.url,
					"--kind",
					"clone",
					"--path",
					"co/shared",
				]);
				assert.strictEqual(added.exitCode, 0, `${added.stdout}${added.stderr}`);
				const lines = linesOf(added.stdout);
				assert.isTrue(
					lines.some((line) => line.startsWith("skipped shared: ")),
					added.stdout,
				);
				assert.strictEqual(lines.at(-1), "the checkout is declared; it was not changed (uncommitted changes)");
				assert.notInclude(added.stdout, "when the repository is reachable");
			}),
	);

	it.effect("a fast-forward adds no note: the checkout is there and current", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const shared = yield* remote(sandbox);
			yield* consumer(sandbox);
			const at = join(sandbox.cwd, "co", "shared");
			git(sandbox.cwd, ["clone", "-q", shared.url, at]);
			yield* shared.push({ "patterns/b.md": note() }, "more");
			const added = yield* run(sandbox, [
				"bundles",
				"add",
				"acme/shared",
				"--url",
				shared.url,
				"--kind",
				"clone",
				"--path",
				"co/shared",
			]);
			assert.strictEqual(added.exitCode, 0, `${added.stdout}${added.stderr}`);
			const lines = linesOf(added.stdout);
			assert.include(lines, "updated shared (fast-forwarded)");
			assert.notInclude(added.stdout, "the checkout is declared");
		}),
	);

	it.effect("--format json prints one document: added, and the mount envelope (null with --no-mount)", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const shared = yield* remote(sandbox);
			yield* consumer(sandbox);
			const noMount = yield* run(sandbox, [
				"bundles",
				"add",
				"acme/shared",
				"--url",
				shared.url,
				"--name",
				"first",
				"--path",
				"bundles/first",
				"--no-mount",
				"--format",
				"json",
			]);
			assert.strictEqual(noMount.exitCode, 0, noMount.stderr);
			assert.strictEqual(noMount.stdout.trimEnd().split("\n").length, 1);
			const first = Schema.decodeUnknownSync(BundlesAddEnvelope)(JSON.parse(noMount.stdout));
			assert.deepStrictEqual(first.added, {
				name: "first",
				config_path: join(sandbox.cwd, "okfit.toml"),
				local: false,
			});
			assert.isNull(first.mount);

			const mounted = yield* run(sandbox, ["bundles", "add", "acme/shared", "--url", shared.url, "--format", "json"]);
			assert.strictEqual(mounted.exitCode, 0, mounted.stderr);
			assert.strictEqual(mounted.stdout.trimEnd().split("\n").length, 1);
			const second = Schema.decodeUnknownSync(BundlesAddEnvelope)(JSON.parse(mounted.stdout));
			assert.strictEqual(second.command, "bundles add");
			assert.strictEqual(second.mount?.command, "bundles mount");
			assert.deepStrictEqual(
				second.mount?.checkouts.map((c) => [c.name, c.action, c.state]),
				[["shared", "added", "present"]],
			);
			assert.strictEqual(second.exit_code, 0);

			const refused = yield* run(sandbox, ["bundles", "add", "acme/shared", "--url", shared.url, "--format", "json"]);
			assert.strictEqual(refused.exitCode, 64);
			assert.strictEqual((JSON.parse(refused.stdout) as { exit_code: number }).exit_code, 64);
		}),
	);

	it.effect(
		"a config path that is a link leaving its directory is refused (64) and nothing is written through it",
		() =>
			Effect.gen(function* () {
				const sandbox = yield* sandboxOf();
				const shared = yield* remote(sandbox);
				const real = join(dirname(sandbox.cwd), "real.toml");
				yield* Effect.promise(async () => {
					await writeFile(real, '[bundle]\npath = "okf"\nprofile = "none"\n');
					await mkdir(join(sandbox.cwd, "okf"), { recursive: true });
					await writeFile(join(sandbox.cwd, "okf", "index.md"), "# Index\n");
					await symlink(real, join(sandbox.cwd, "okfit.toml"));
				});
				const before = yield* Effect.promise(() => projectBytes(sandbox));
				const added = yield* run(sandbox, ["bundles", "add", "acme/shared", "--url", shared.url, "--kind", "clone"]);
				assert.strictEqual(added.exitCode, 64, `${added.stdout}${added.stderr}`);
				assert.include(
					added.stderr,
					`${join(sandbox.cwd, "okfit.toml")} is a symbolic link; okfit does not write through links: edit the file it points to, or pass --config <that file>`,
				);
				assert.notInclude(added.stderr, "PlatformError");
				assert.notInclude(added.stderr, "AtomicFile");
				assert.deepStrictEqual(yield* Effect.promise(() => projectBytes(sandbox)), before);
				assert.strictEqual(
					yield* Effect.promise(() => readFile(real, "utf8")),
					'[bundle]\npath = "okf"\nprofile = "none"\n',
				);
			}),
	);

	it.effect("with no project config it is exit 64 and says to run okfit init", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const before = yield* Effect.promise(() => projectBytes(sandbox));
			const added = yield* run(sandbox, ["bundles", "add", "acme/shared", "--url", "file:///nowhere"]);
			assert.strictEqual(added.exitCode, 64, `${added.stdout}${added.stderr}`);
			assert.include(`${added.stdout}${added.stderr}`, "okfit init");
			assert.deepStrictEqual(yield* Effect.promise(() => projectBytes(sandbox)), before);
		}),
	);
	it.effect("--no-local is an unrecognised flag (64) for add, in human and json, and nothing is written", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const shared = yield* remote(sandbox);
			yield* consumer(sandbox);
			const before = yield* Effect.promise(() => projectBytes(sandbox));
			const added = yield* run(sandbox, ["bundles", "add", "acme/shared", "--url", shared.url, "--no-local"]);
			assert.strictEqual(added.exitCode, 64, `${added.stdout}${added.stderr}`);
			assert.include(`${added.stdout}${added.stderr}`, "Unrecognized flag: --no-local");
			const json = yield* run(sandbox, [
				"bundles",
				"add",
				"acme/shared",
				"--url",
				shared.url,
				"--no-local",
				"--format",
				"json",
			]);
			assert.strictEqual(json.exitCode, 64, `${json.stdout}${json.stderr}`);
			const document = JSON.parse(json.stdout) as {
				readonly exit_code: number;
				readonly error: { readonly message: string };
			};
			assert.strictEqual(document.exit_code, 64);
			assert.include(document.error.message, "--no-local");
			const help = yield* run(sandbox, ["bundles", "add", "--help"]);
			assert.notInclude(help.stdout, "--no-local");
			assert.include(help.stdout, "--local");
			assert.deepStrictEqual(yield* Effect.promise(() => projectBytes(sandbox)), before);
		}),
	);

	it.effect("a refusal does not repeat the checkout's name as a prefix", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const other = yield* makeRemote(remotesDir(sandbox), remoteFiles("other"), { name: "other" });
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [{ name: "taken", url: other.url, path: "bundles/taken", kind: "submodule" }]),
			);
			const taken = yield* run(sandbox, ["bundles", "add", "acme/taken", "--url", other.url]);
			assert.strictEqual(taken.exitCode, 64);
			assert.strictEqual(taken.stderr.trim(), 'error: checkout "taken" is already declared in the project config');
		}),
	);

	it.effect(
		"a credential in --url or <repo> is refused for the project config (value never echoed); scp and ssh users are fine",
		() =>
			Effect.gen(function* () {
				const sandbox = yield* sandboxOf();
				yield* consumer(sandbox);
				const before = yield* Effect.promise(() => projectBytes(sandbox));
				for (const url of [
					"https://user:s3cr3t@example.invalid/a/b.git",
					"https://ghp_s3cr3ttoken@example.invalid/a/b.git",
				]) {
					const refused = yield* run(sandbox, ["bundles", "add", "acme/shared", "--url", url, "--no-mount"]);
					assert.strictEqual(refused.exitCode, 64, refused.stderr);
					assert.include(refused.stderr, "--local");
					assert.include(refused.stderr, "credential helper");
					assert.notInclude(`${refused.stdout}${refused.stderr}`, "s3cr3t");
					assert.deepStrictEqual(yield* Effect.promise(() => projectBytes(sandbox)), before);
				}
				const viaRepo = yield* run(sandbox, [
					"bundles",
					"add",
					"https://user:s3cr3t@example.invalid/a/b.git",
					"--no-mount",
				]);
				assert.strictEqual(viaRepo.exitCode, 64, viaRepo.stderr);
				assert.notInclude(`${viaRepo.stdout}${viaRepo.stderr}`, "s3cr3t");
				for (const [index, url] of ["git@example.invalid:a/b.git", "ssh://git@example.invalid/a/b.git"].entries()) {
					const allowed = yield* run(sandbox, [
						"bundles",
						"add",
						"acme/shared",
						"--name",
						`ok${String(index)}x`,
						"--url",
						url,
						"--no-mount",
					]);
					assert.strictEqual(allowed.exitCode, 0, allowed.stderr);
				}
			}),
	);

	it.effect("--local allows a credential and says on stderr to keep the local file out of version control", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			yield* consumer(sandbox);
			const added = yield* run(sandbox, [
				"bundles",
				"add",
				"acme/shared",
				"--url",
				"https://user:s3cr3t@example.invalid/a/b.git",
				"--local",
				"--no-mount",
			]);
			assert.strictEqual(added.exitCode, 0, added.stderr);
			assert.include(
				added.stderr,
				"the local config now holds a credential; keep okfit.local.toml out of version control",
			);
			assert.notInclude(`${added.stdout}${added.stderr}`, "s3cr3t");
			assert.include(yield* Effect.promise(() => readFile(join(sandbox.cwd, "okfit.local.toml"), "utf8")), "s3cr3t");
		}),
	);

	it.effect(
		"--local beside a custom --config puts that exact file under .gitignore; in a non-git project no .gitignore appears",
		() =>
			Effect.gen(function* () {
				const sandbox = yield* sandboxOf();
				yield* Effect.promise(async () => {
					await mkdir(join(sandbox.cwd, "x"), { recursive: true });
					await writeFile(join(sandbox.cwd, "x", "custom.toml"), '[bundle]\npath = "../okf"\nprofile = "none"\n');
					await mkdir(join(sandbox.cwd, "okf"), { recursive: true });
					await writeFile(join(sandbox.cwd, "okf", "index.md"), "# Index\n");
				});
				const args = (repo: string) => [
					"bundles",
					"add",
					repo,
					"--local",
					"--url",
					`file:///nowhere/${repo.slice(-3)}`,
					"--config",
					"x/custom.toml",
					"--no-mount",
				];
				// not a repository yet: the table is written, nothing is created beside it
				const plain = yield* run(sandbox, args("acme/one"));
				assert.strictEqual(plain.exitCode, 0, plain.stderr);
				assert.isFalse(existsSync(join(sandbox.cwd, ".gitignore")));
				git(sandbox.cwd, ["init", "-q", "-b", "main"]);
				const added = yield* run(sandbox, args("acme/two"));
				assert.strictEqual(added.exitCode, 0, added.stderr);
				assert.include(
					yield* Effect.promise(() => readFile(join(sandbox.cwd, "x", "custom.local.toml"), "utf8")),
					"[checkouts.two]",
				);
				// git check-ignore exits 0 and prints the path when it is ignored (git() throws otherwise)
				assert.strictEqual(git(sandbox.cwd, ["check-ignore", "x/custom.local.toml"]), "x/custom.local.toml");
			}),
	);

	it.effect(
		"a read-only config is exit 1 with a clean sentence; a leftover lock is exit 1 with the hint and validate ignores it",
		() =>
			Effect.gen(function* () {
				const sandbox = yield* sandboxOf();
				const shared = yield* remote(sandbox);
				yield* consumer(sandbox);
				const file = join(sandbox.cwd, "okfit.toml");
				const bytes = yield* Effect.promise(() => readFile(file, "utf8"));
				yield* Effect.promise(() => chmod(file, 0o444));
				const readOnly = yield* run(sandbox, ["bundles", "add", "acme/shared", "--url", shared.url, "--no-mount"]);
				yield* Effect.promise(() => chmod(file, 0o644));
				assert.strictEqual(readOnly.exitCode, 1, `${readOnly.stdout}${readOnly.stderr}`);
				assert.include(readOnly.stderr, `cannot write ${file}: permission denied`);
				assert.notInclude(readOnly.stderr, "PlatformError");
				assert.notInclude(readOnly.stderr, ".effected-");
				assert.strictEqual(yield* Effect.promise(() => readFile(file, "utf8")), bytes);

				yield* Effect.promise(() => writeFile(`${file}.okfit-lock`, "123 2026-01-01T00:00:00.000Z\n"));
				const locked = yield* run(sandbox, ["bundles", "add", "acme/shared", "--url", shared.url, "--no-mount"]);
				assert.strictEqual(locked.exitCode, 1, `${locked.stdout}${locked.stderr}`);
				assert.include(
					locked.stderr,
					`another okfit process is editing ${file} (lock ${file}.okfit-lock); if none is running, delete the lock file`,
				);
				assert.strictEqual(yield* Effect.promise(() => readFile(file, "utf8")), bytes);
				// a leftover lock is not a config name: nothing else notices it
				const validate = yield* run(sandbox, ["validate"]);
				assert.strictEqual(validate.exitCode, 0, `${validate.stdout}${validate.stderr}`);
			}),
	);

	it.effect(
		"ten rounds of two simultaneous adds: both tables, or one exit 1 with the lock message and exactly the other's table",
		() =>
			Effect.gen(function* () {
				for (let round = 0; round < 10; round++) {
					const sandbox = yield* sandboxOf();
					yield* consumer(sandbox);
					const file = join(sandbox.cwd, "okfit.toml");
					const args = (repo: string) => [
						"bundles",
						"add",
						repo,
						"--url",
						`file:///nowhere/${repo.slice(-2)}`,
						"--kind",
						"clone",
						"--no-mount",
					];
					const [first, second] = yield* Effect.all([run(sandbox, args("x/ca")), run(sandbox, args("x/cb"))], {
						concurrency: 2,
					});
					const text = yield* Effect.promise(() => readFile(file, "utf8"));
					const has = (name: string) => text.includes(`[checkouts.${name}]`);
					for (const [result, name] of [
						[first, "ca"],
						[second, "cb"],
					] as const) {
						if (result.exitCode === 0) {
							assert.isTrue(has(name), `round ${String(round)}: ${name} exited 0 but is missing\n${text}`);
						} else {
							assert.strictEqual(result.exitCode, 1, result.stderr);
							assert.include(result.stderr, "another okfit process is editing");
							assert.isFalse(has(name));
						}
					}
					assert.isTrue(has("ca") || has("cb"));
					assert.isFalse(existsSync(`${file}.okfit-lock`), "no lock left behind");
				}
			}),
		180_000,
	);

	it.effect("--format json when the mount leaves the set invalid: one document, added present, exit_code 64", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const first = yield* makeRemote(remotesDir(sandbox), remoteFiles("patterns"), { name: "first" });
			const second = yield* makeRemote(remotesDir(sandbox), remoteFiles("patterns"), { name: "second" });
			yield* consumer(sandbox);
			const one = yield* run(sandbox, ["bundles", "add", "acme/first", "--url", first.url]);
			assert.strictEqual(one.exitCode, 0, `${one.stdout}${one.stderr}`);
			const two = yield* run(sandbox, ["bundles", "add", "acme/second", "--url", second.url, "--format", "json"]);
			assert.strictEqual(two.exitCode, 64, `${two.stdout}${two.stderr}`);
			assert.strictEqual(two.stdout.trimEnd().split("\n").length, 1);
			const document = Schema.decodeUnknownSync(BundlesAddEnvelope)(JSON.parse(two.stdout));
			assert.strictEqual(document.added.name, "second");
			assert.strictEqual(document.exit_code, 64);
			assert.include(
				yield* Effect.promise(() => readFile(join(sandbox.cwd, "okfit.toml"), "utf8")),
				"[checkouts.second]",
			);
		}),
	);

	it.effect("a clone at exactly the project's own bundle directory and a clone outside the project are accepted", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			yield* consumer(sandbox);
			const same = yield* run(sandbox, [
				"bundles",
				"add",
				"acme/same",
				"--kind",
				"clone",
				"--path",
				"okf",
				"--url",
				"file:///nowhere/same",
				"--no-mount",
			]);
			assert.strictEqual(same.exitCode, 0, same.stderr);
			const outside = yield* run(sandbox, [
				"bundles",
				"add",
				"acme/away",
				"--kind",
				"clone",
				"--path",
				"../away",
				"--url",
				"file:///nowhere/away",
				"--no-mount",
			]);
			assert.strictEqual(outside.exitCode, 0, outside.stderr);
		}),
	);
	it.effect(
		"the same name added to the project file and the local file at once: never both exit 0, never in both files; different names still both land",
		() =>
			Effect.gen(function* () {
				for (let round = 0; round < 10; round++) {
					const sandbox = yield* sandboxOf();
					yield* consumer(sandbox);
					const project = join(sandbox.cwd, "okfit.toml");
					const local = join(sandbox.cwd, "okfit.local.toml");
					const args = (repo: string, extra: ReadonlyArray<string>) => [
						"bundles",
						"add",
						repo,
						"--url",
						"file:///nowhere/dup",
						"--kind",
						"clone",
						"--no-mount",
						...extra,
					];
					const [first, second] = yield* Effect.all(
						[run(sandbox, args("x/dup", [])), run(sandbox, args("y/dup", ["--local"]))],
						{ concurrency: 2 },
					);
					const where = [project, local].filter(
						(file) => existsSync(file) && readFileSync(file, "utf8").includes("[checkouts.dup]"),
					);
					assert.strictEqual(where.length, 1, `round ${String(round)}: in ${String(where.length)} files`);
					assert.isFalse(
						[first, second].every((result) => result.exitCode === 0),
						`round ${String(round)}: both exited 0`,
					);
					for (const result of [first, second]) {
						if (result.exitCode !== 0) {
							assert.isTrue(
								result.exitCode === 64 || result.exitCode === 1,
								`round ${String(round)}: ${String(result.exitCode)} ${result.stderr}`,
							);
							assert.match(result.stderr, /already declared|another okfit process is editing/);
						}
					}
					assert.isFalse(existsSync(`${project}.okfit-lock`));
				}
			}),
		180_000,
	);

	it.effect("a credential in a fragment, or a user on git+https, is refused for the project config", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			yield* consumer(sandbox);
			const before = yield* Effect.promise(() => projectBytes(sandbox));
			for (const url of ["https://example.invalid/a/b#TOKXYZ", "git+https://TOKXYZ@example.invalid/a/b"]) {
				const refused = yield* run(sandbox, ["bundles", "add", "acme/shared", "--url", url, "--no-mount"]);
				assert.strictEqual(refused.exitCode, 64, refused.stderr);
				assert.notInclude(`${refused.stdout}${refused.stderr}`, "TOKXYZ");
				assert.deepStrictEqual(yield* Effect.promise(() => projectBytes(sandbox)), before);
			}
		}),
	);

	it.effect("a schema refusal names the flag and carries no document pointer", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			yield* consumer(sandbox);
			const refused = yield* run(sandbox, [
				"bundles",
				"add",
				"acme/shared",
				"--branch",
				"a b",
				"--url",
				"file:///x",
				"--no-mount",
			]);
			assert.strictEqual(refused.exitCode, 64);
			assert.strictEqual(refused.stderr.trim().split("\n").length, 1);
			assert.match(refused.stderr, /^error: --branch: /);
			assert.notInclude(refused.stderr, 'at ["checkouts"]');
		}),
	);

	it.effect("--local with a standard name writes all three standard entries into .gitignore", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			yield* consumer(sandbox);
			git(sandbox.cwd, ["rm", "-q", ".gitignore"]);
			git(sandbox.cwd, ["commit", "-qm", "no ignore"]);
			const added = yield* run(sandbox, [
				"bundles",
				"add",
				"acme/shared",
				"--url",
				"file:///x",
				"--local",
				"--no-mount",
			]);
			assert.strictEqual(added.exitCode, 0, added.stderr);
			const ignore = yield* Effect.promise(() => readFile(join(sandbox.cwd, ".gitignore"), "utf8"));
			for (const entry of ["/okfit.local.toml", "/.okfit.local.toml", "/.config/okfit.local.toml"]) {
				assert.include(ignore, entry);
			}
		}),
	);

	it.effect("an unreadable config prints the same single line and exit 3 as validate (okfit's code for it)", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			yield* consumer(sandbox);
			const file = join(sandbox.cwd, "okfit.toml");
			yield* Effect.promise(() => chmod(file, 0o000));
			const added = yield* run(sandbox, ["bundles", "add", "acme/shared", "--url", "file:///x", "--no-mount"]);
			const validate = yield* run(sandbox, ["validate"]);
			yield* Effect.promise(() => chmod(file, 0o644));
			assert.strictEqual(added.exitCode, 3, added.stderr);
			assert.strictEqual(validate.exitCode, 3);
			assert.strictEqual(added.stderr, validate.stderr);
			assert.strictEqual(added.stderr.trim().split("\n").length, 1);
		}),
	);

	it.effect("a leftover lock says which file to delete, and a directory in the lock's place reads the same", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			yield* consumer(sandbox);
			const file = join(sandbox.cwd, "okfit.toml");
			const lock = `${file}.okfit-lock`;
			yield* Effect.promise(() => writeFile(lock, "4242 2026-01-01T00:00:00.000Z\n"));
			const held = yield* run(sandbox, ["bundles", "add", "acme/shared", "--url", "file:///x", "--no-mount"]);
			assert.strictEqual(held.exitCode, 1, held.stderr);
			assert.include(
				held.stderr,
				`another okfit process is editing ${file} (lock ${lock}); if none is running, delete the lock file`,
			);
			yield* Effect.promise(() => rm(lock));
			yield* Effect.promise(() => mkdir(lock));
			const inTheWay = yield* run(sandbox, ["bundles", "add", "acme/shared", "--url", "file:///x", "--no-mount"]);
			assert.strictEqual(inTheWay.exitCode, 1, inTheWay.stderr);
			assert.include(
				inTheWay.stderr,
				`another okfit process is editing ${file} (lock ${lock}); if none is running, delete the lock file`,
			);
		}),
	);
});

describe("okfit bundles: output that must not mislead", () => {
	it.effect("--fetch against a remote that is gone says so, keeps exit 0 and reports the counts as last fetched", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const gone = yield* makeRemote(remotesDir(sandbox), remoteFiles("gone"), { name: "gone" });
			const ok = yield* makeRemote(remotesDir(sandbox), remoteFiles("ok"), { name: "ok" });
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [
					{ name: "gone", url: gone.url, path: "co/gone", kind: "clone" },
					{ name: "ok", url: ok.url, path: "co/ok", kind: "clone" },
				]),
			);
			assert.strictEqual((yield* run(sandbox, ["bundles", "mount"])).exitCode, 0);
			yield* Effect.promise(() => rm(gone.path, { recursive: true, force: true }));

			// control: the reachable checkout fetches and is current
			const text = yield* run(sandbox, ["bundles", "--fetch"]);
			assert.strictEqual(text.exitCode, 0, text.stderr);
			const lines = linesOf(text.stdout);
			assert.isTrue(
				lines.some(
					(line) => line.startsWith("  could not reach the remote: ") && line.endsWith("(counts are as last fetched)"),
				),
				text.stdout,
			);
			assert.include(lines, "  present, up to date with origin/main as last fetched");
			assert.include(lines, "  present, up to date with origin/main");

			const json = envelopeOf(yield* run(sandbox, ["bundles", "--fetch", "--format", "json"]));
			assert.strictEqual(json.exit_code, 0);
			const [goneRow, okRow] = json.checkouts;
			assert.isString(goneRow?.git?.fetch_problem);
			assert.isUndefined(goneRow?.git?.fetched_now);
			assert.isUndefined(okRow?.git?.fetch_problem);
			assert.strictEqual(okRow?.git?.fetched_now, true);
			// without --fetch nothing is attempted, so nothing is a problem
			const plain = envelopeOf(yield* run(sandbox, ["bundles", "--format", "json"]));
			assert.isUndefined(plain.checkouts[0]?.git?.fetch_problem);
			assert.isUndefined(plain.checkouts[1]?.git?.fetched_now);
		}),
	);

	it.effect("names a clone on another branch and a detached clone, which `update` will skip", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const a = yield* makeRemote(remotesDir(sandbox), remoteFiles("a"), { name: "a" });
			const b = yield* makeRemote(remotesDir(sandbox), remoteFiles("b"), { name: "b" });
			const c = yield* makeRemote(remotesDir(sandbox), remoteFiles("c"), { name: "c" });
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [
					{ name: "healthy", url: a.url, path: "co/healthy", kind: "clone" },
					{ name: "side", url: b.url, path: "co/side", kind: "clone" },
					{ name: "loose", url: c.url, path: "co/loose", kind: "clone" },
				]),
			);
			assert.strictEqual((yield* run(sandbox, ["bundles", "mount"])).exitCode, 0);
			git(join(sandbox.cwd, "co", "side"), ["checkout", "-q", "-b", "side"]);
			const loose = join(sandbox.cwd, "co", "loose");
			git(loose, ["checkout", "-q", "--detach"]);
			const head7 = git(loose, ["rev-parse", "HEAD"]).slice(0, 7);

			const list = yield* run(sandbox, ["bundles"]);
			assert.strictEqual(list.exitCode, 0, list.stderr);
			const lines = linesOf(list.stdout);
			// the healthy clone reads as it always did; the other two say where they are
			assert.include(lines, "  present, up to date with origin/main as last fetched");
			assert.include(lines, "  present, on branch side (follows main), up to date with origin/main as last fetched");
			assert.include(lines, `  present, detached at ${head7}, up to date with origin/main as last fetched`);
			const update = yield* run(sandbox, ["bundles", "update"]);
			assert.include(update.stdout, "skipped side: it is on a branch other than the one it follows");
			assert.include(update.stdout, "skipped loose: HEAD is detached");
		}),
	);
});

describe("okfit bundles: a checkout that can never be mounted as declared (invalid) fails mount and update with 64", () => {
	/**
	 * `inner` is declared at `bundles/outer/inner`, a path through a link stored in the unmanaged checkout `outer`: its
	 * row is `invalid`. `ok` is a valid clone; with `withBad`, `bad` is a mounted clone whose remote then advertises a ref
	 * that names no object, so a fetch in it is a git failure row.
	 */
	const layout = (options: { readonly withBad: boolean; readonly mountOk: boolean }) =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const outside = join(dirname(sandbox.cwd), "outside");
			const ok = yield* makeRemote(remotesDir(sandbox), remoteFiles("ok"), { name: "ok" });
			const inner = yield* makeRemote(remotesDir(sandbox), remoteFiles("inner"), { name: "inner" });
			const bad = yield* makeRemote(remotesDir(sandbox), remoteFiles("bad"), { name: "bad" });
			yield* Effect.promise(async () => {
				await mkdir(join(sandbox.cwd, "bundles", "outer"), { recursive: true });
				await writeFile(join(sandbox.cwd, "bundles", "outer", "README.md"), "# outer\n");
				git(dirname(sandbox.cwd), ["clone", "-q", inner.url, outside]);
				await symlink("../../../outside", join(sandbox.cwd, "bundles", "outer", "inner"));
			});
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [
					{ name: "outer", url: "file:///nowhere/outer.git", path: "bundles/outer", kind: "path" },
					{ name: "inner", url: inner.url, path: "bundles/outer/inner", kind: "clone" },
					{ name: "ok", url: ok.url, path: "co/ok", kind: "clone" },
					...(options.withBad ? [{ name: "bad", url: bad.url, path: "co/bad", kind: "clone" as const }] : []),
				]),
			);
			if (options.mountOk) assert.strictEqual((yield* run(sandbox, ["bundles", "mount", "ok"])).exitCode, 0);
			if (options.withBad) {
				assert.strictEqual((yield* run(sandbox, ["bundles", "mount", "bad"])).exitCode, 0);
				yield* Effect.promise(() =>
					writeFile(join(bad.path, "refs", "heads", "main"), "0000000000000000000000000000000000000001\n"),
				);
			}
			return { sandbox, outside };
		});

	const CONFIG_LINE =
		"error: 1 checkout(s) cannot be mounted as declared: inner; fix the config (see the invalid rows above)";

	it.effect("mount, unnamed: the valid checkout is cloned, the invalid row prints, exit 64 and the stderr line", () =>
		Effect.gen(function* () {
			const { sandbox, outside } = yield* layout({ withBad: false, mountOk: false });
			const before = yield* Effect.promise(() => snapshot(outside));
			const text = yield* run(sandbox, ["bundles", "mount"]);
			assert.strictEqual(text.exitCode, 64, text.stderr);
			assert.include(linesOf(text.stdout), "cloned ok");
			assert.isTrue(
				linesOf(text.stdout).some((line) => line.startsWith("  invalid: ")),
				text.stdout,
			);
			assert.include(linesOf(text.stderr), CONFIG_LINE);
			assert.isTrue(existsSync(join(sandbox.cwd, "co", "ok", ".git")), "the valid checkout was mounted");
			assert.deepStrictEqual(yield* Effect.promise(() => snapshot(outside)), before, "the outside is untouched");
			// once more as JSON: one document, exit_code 64 equal to the process exit, the rows and the message
			const json = yield* run(sandbox, ["bundles", "mount", "--format", "json"]);
			assert.strictEqual(json.exitCode, 64);
			assert.strictEqual(json.stdout.trimEnd().split("\n").length, 1);
			const envelope = envelopeOf(json);
			assert.strictEqual(envelope.exit_code, 64);
			assert.strictEqual(envelope.config_error, CONFIG_LINE.slice("error: ".length));
			assert.strictEqual(envelope.set_error, undefined);
			assert.deepStrictEqual(
				envelope.checkouts.filter((c) => c.state === "invalid").map((c) => c.name),
				["inner"],
			);
			assert.include(linesOf(json.stderr), CONFIG_LINE);
		}),
	);

	it.effect("mount, named invalid: 64 (it was 1); named valid while another is invalid: 0", () =>
		Effect.gen(function* () {
			const { sandbox } = yield* layout({ withBad: false, mountOk: false });
			const named = yield* run(sandbox, ["bundles", "mount", "inner"]);
			assert.strictEqual(named.exitCode, 64, named.stderr);
			assert.include(linesOf(named.stderr), CONFIG_LINE);
			assert.strictEqual(
				envelopeOf(yield* run(sandbox, ["bundles", "mount", "inner", "--format", "json"])).exit_code,
				64,
			);
			const valid = yield* run(sandbox, ["bundles", "mount", "ok"]);
			assert.strictEqual(valid.exitCode, 0, valid.stderr);
			assert.notInclude(valid.stderr, "cannot be mounted");
			const validJson = envelopeOf(yield* run(sandbox, ["bundles", "mount", "ok", "--format", "json"]));
			assert.strictEqual(validJson.exit_code, 0);
			assert.strictEqual(validJson.config_error, undefined);
		}),
	);

	it.effect("update: the same, unnamed 64, named invalid 64, named valid 0", () =>
		Effect.gen(function* () {
			const { sandbox } = yield* layout({ withBad: false, mountOk: true });
			const all = yield* run(sandbox, ["bundles", "update"]);
			assert.strictEqual(all.exitCode, 64, all.stderr);
			assert.include(linesOf(all.stdout), "unchanged ok");
			assert.include(linesOf(all.stderr), CONFIG_LINE);
			const named = yield* run(sandbox, ["bundles", "update", "inner"]);
			assert.strictEqual(named.exitCode, 64, named.stderr);
			assert.strictEqual(envelopeOf(yield* run(sandbox, ["bundles", "update", "--format", "json"])).exit_code, 64);
			const valid = yield* run(sandbox, ["bundles", "update", "ok"]);
			assert.strictEqual(valid.exitCode, 0, valid.stderr);
		}),
	);

	it.effect(
		"the list is unchanged unnamed (0, with or without --fetch); a named invalid row is 64; a named valid one 0",
		() =>
			Effect.gen(function* () {
				const { sandbox } = yield* layout({ withBad: false, mountOk: true });
				for (const args of [["bundles"], ["bundles", "--fetch"]]) {
					const list = yield* run(sandbox, args);
					assert.strictEqual(list.exitCode, 0, `${args.join(" ")}: ${list.stderr}`);
					assert.notInclude(list.stderr, "cannot be mounted");
					assert.isTrue(linesOf(list.stdout).some((line) => line.startsWith("  invalid: ")));
				}
				for (const args of [
					["bundles", "inner"],
					["bundles", "--fetch", "inner"],
				]) {
					const named = yield* run(sandbox, args);
					assert.strictEqual(named.exitCode, 64, `${args.join(" ")}: ${named.stderr}`);
					assert.include(
						linesOf(named.stderr),
						"error: 1 checkout(s) cannot be used as declared: inner; fix the config (see the invalid rows above)",
					);
					const namedJson = envelopeOf(yield* run(sandbox, [...args, "--format", "json"]));
					assert.strictEqual(namedJson.exit_code, 64);
				}
				const valid = yield* run(sandbox, ["bundles", "ok"]);
				assert.strictEqual(valid.exitCode, 0, valid.stderr);
				const json = envelopeOf(yield* run(sandbox, ["bundles", "--format", "json"]));
				assert.strictEqual(json.exit_code, 0);
				assert.strictEqual(json.config_error, undefined);
			}),
	);

	it.effect("an invalid row beside a git failure row: 64 wins, both rows print", () =>
		Effect.gen(function* () {
			const { sandbox } = yield* layout({ withBad: true, mountOk: true });
			for (const verb of ["mount", "update"] as const) {
				const out = yield* run(sandbox, ["bundles", verb]);
				assert.strictEqual(out.exitCode, 64, `${verb}: ${out.stderr}`);
				assert.isTrue(
					linesOf(out.stdout).some((line) => line.startsWith("failed bad: ")),
					out.stdout,
				);
				assert.isTrue(
					linesOf(out.stdout).some((line) => line.startsWith("  invalid: ")),
					out.stdout,
				);
				assert.include(linesOf(out.stderr), CONFIG_LINE);
				const json = envelopeOf(yield* run(sandbox, ["bundles", verb, "--format", "json"]));
				assert.strictEqual(json.exit_code, 64);
				assert.isDefined(json.checkouts.find((c) => c.name === "bad")?.error);
			}
			// the git failure alone (named) stays 1
			const alone = yield* run(sandbox, ["bundles", "update", "bad"]);
			assert.strictEqual(alone.exitCode, 1, alone.stderr);
			// the list: a named invalid row beside a named failing row under --fetch is 64, both rows printed
			const listed = yield* run(sandbox, ["bundles", "--fetch", "bad", "inner"]);
			assert.strictEqual(listed.exitCode, 64, listed.stderr);
			assert.isTrue(
				linesOf(listed.stdout).some((line) => line.startsWith("failed bad: ")),
				listed.stdout,
			);
			assert.isTrue(
				linesOf(listed.stdout).some((line) => line.startsWith("  invalid: ")),
				listed.stdout,
			);
		}),
	);
});

describe("okfit bundles: a mounted repository whose root config cannot be read", () => {
	it.effect("lists it present with `bundles: could not be read: ...`, and the JSON says why", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const broken = yield* makeRemote(
				remotesDir(sandbox),
				{ "okfit.toml": "[bundle_set\n", "kit/okfit.toml": OWN_CONFIG, "kit/index.md": "# I\n" },
				{ name: "broken" },
			);
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [{ name: "broken", url: broken.url, path: "co/broken", kind: "clone" }]),
			);
			const mount = yield* run(sandbox, ["bundles", "mount"]);
			assert.strictEqual(mount.exitCode, 0, mount.stderr);
			assert.isTrue(
				linesOf(mount.stdout).some((line) => line.startsWith("  bundles: could not be read: ")),
				mount.stdout,
			);
			const list = yield* run(sandbox, ["bundles"]);
			assert.strictEqual(list.exitCode, 0, list.stderr);
			const lines = linesOf(list.stdout);
			assert.include(lines, "  present, up to date with origin/main as last fetched");
			assert.isTrue(
				lines.some((line) => line.startsWith("  bundles: could not be read: ")),
				list.stdout,
			);
			assert.isTrue(lines.some((line) => line.includes("were not resolved")));
			const json = envelopeOf(yield* run(sandbox, ["bundles", "--format", "json"]));
			assert.deepStrictEqual(json.checkouts[0]?.bundles, []);
			assert.include(json.checkouts[0]?.bundles_problem ?? "", "were not resolved");
		}),
	);
});

describe("okfit: no command runs a nested repository's programs through the project's own git", () => {
	it.effect(
		"bundles, --fetch, mount, update and context leave two armed nested repositories' hooks and fsmonitor alone",
		() =>
			Effect.gen(function* () {
				const sandbox = yield* sandboxOf();
				const remotes = remotesDir(sandbox);
				const subA = yield* makeRemote(remotes, remoteFiles("alpha"), { name: "suba" });
				const subB = yield* makeRemote(remotes, remoteFiles("beta"), { name: "subb" });
				const sup = yield* makeRemote(remotes, { "readme.md": "super\n" }, { name: "super" });
				yield* Effect.promise(() =>
					writeConsumer(sandbox, [
						{ name: "aa", url: subA.url, path: "vendor/a", kind: "submodule" },
						{ name: "bb", url: subB.url, path: "vendor/b", kind: "submodule" },
					]),
				);
				const first = yield* run(sandbox, ["bundles", "mount"]);
				assert.strictEqual(first.exitCode, 0, first.stderr + first.stdout);
				// a RELATIVE .gitmodules url, resolved against the project's own remote, and a hand clone where b was registered
				git(sandbox.cwd, ["remote", "add", "origin", sup.url]);
				yield* Effect.promise(async () => {
					const file = join(sandbox.cwd, ".gitmodules");
					const text = (await readFile(file, "utf8")).replace(subA.url, "../suba.git").replace(subB.url, "../subb.git");
					await writeFile(file, text);
				});
				git(sandbox.cwd, ["submodule", "deinit", "-q", "-f", "--", "vendor/b"]);
				yield* Effect.promise(async () => {
					await rm(join(sandbox.cwd, ".git", "modules", "vendor", "b"), { recursive: true, force: true });
					await rm(join(sandbox.cwd, "vendor", "b"), { recursive: true, force: true });
				});
				git(sandbox.cwd, ["clone", "-q", subB.url, join(sandbox.cwd, "vendor", "b")]);
				const root = dirname(sandbox.cwd);
				const marks = { a: join(root, "a.marker"), b: join(root, "b.marker"), fs: join(root, "fs.marker") };
				const hook = async (dir: string, marker: string) => {
					await mkdir(join(dir, "hooks"), { recursive: true });
					await writeFile(join(dir, "hooks", "post-index-change"), `#!/bin/sh\nprintf ran >> '${marker}'\n`);
					await chmod(join(dir, "hooks", "post-index-change"), 0o755);
				};
				yield* Effect.promise(async () => {
					await hook(git(join(sandbox.cwd, "vendor", "a"), ["rev-parse", "--absolute-git-dir"]), marks.a);
					await hook(join(sandbox.cwd, "vendor", "b", ".git"), marks.b);
					const script = join(root, "fsmonitor.sh");
					await writeFile(script, `#!/bin/sh\nprintf ran >> '${marks.fs}'\n`);
					await chmod(script, 0o755);
					git(join(sandbox.cwd, "vendor", "b"), ["config", "core.fsmonitor", script]);
				});
				const fired = () =>
					Object.entries(marks)
						.filter(([, file]) => existsSync(file))
						.map(([name]) => name);
				// control: the project's own `git status` runs them
				yield* Effect.promise(async () => git(sandbox.cwd, ["status", "--porcelain"]));
				assert.isAbove(fired().length, 0, "control: plain git status fired a nested program");
				yield* Effect.promise(async () => {
					for (const file of Object.values(marks)) await rm(file, { force: true });
				});
				for (const args of [
					["bundles"],
					["bundles", "--fetch"],
					["bundles", "mount"],
					["bundles", "update"],
					["context", "--format", "json"],
				]) {
					const out = yield* run(sandbox, args);
					assert.strictEqual(out.exitCode, 0, `${args.join(" ")}: ${out.stderr}`);
					assert.deepStrictEqual(fired(), [], args.join(" "));
				}
				// and context knows the hand clone is not initialised, from `submodule status` alone
				const context = JSON.parse((yield* run(sandbox, ["context", "--format", "json"])).stdout) as {
					checkouts: ReadonlyArray<{ name: string; state: string; blocked?: string }>;
				};
				assert.deepStrictEqual(
					context.checkouts.map((c) => [c.name, c.state, c.blocked]),
					[
						["aa", "present", undefined],
						["bb", "present", "not-initialized"],
					],
				);
				assert.deepStrictEqual(fired(), []);
			}),
	);
});

describe("okfit context: the checkouts agree with okfit bundles", () => {
	const contextOf = (sandbox: Sandbox) =>
		Effect.gen(function* () {
			const out = yield* run(sandbox, ["context", "--format", "json"]);
			assert.strictEqual(out.exitCode, 0, out.stderr);
			return JSON.parse(out.stdout) as {
				checkouts: ReadonlyArray<{ name: string; state: string; blocked?: string }>;
			};
		});

	it.effect("a leftover module directory is not-mounted and blocked, as `bundles` skips it", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const shared = yield* makeRemote(remotesDir(sandbox), remoteFiles("patterns"), { name: "shared" });
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [{ name: "shared", url: shared.url, path: "bundles/shared", kind: "submodule" }]),
			);
			assert.strictEqual((yield* run(sandbox, ["bundles", "mount"])).exitCode, 0);
			git(sandbox.cwd, ["commit", "-qm", "mount shared"]);
			git(sandbox.cwd, ["submodule", "deinit", "-q", "-f", "--", "bundles/shared"]);
			const context = yield* contextOf(sandbox);
			assert.deepStrictEqual(
				context.checkouts.map((c) => [c.name, c.state, c.blocked]),
				[["shared", "not-mounted", "leftover-module"]],
			);
			const mount = yield* run(sandbox, ["bundles", "mount"]);
			assert.include(mount.stdout, "skipped shared: a git directory is left over");
			const human = yield* run(sandbox, ["context"]);
			assert.include(human.stdout, "mount will skip it: a git directory is left over");
		}),
	);

	it.effect("a submodule the local file moves is invalid and blocked, not present", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const shared = yield* makeRemote(remotesDir(sandbox), remoteFiles("patterns"), { name: "shared" });
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [{ name: "shared", url: shared.url, path: "bundles/shared", kind: "submodule" }]),
			);
			assert.strictEqual((yield* run(sandbox, ["bundles", "mount"])).exitCode, 0);
			yield* Effect.promise(() =>
				writeFile(join(sandbox.cwd, "okfit.local.toml"), '[checkouts.shared]\npath = "bundles/other"\n'),
			);
			const context = yield* contextOf(sandbox);
			assert.deepStrictEqual(
				context.checkouts.map((c) => [c.name, c.state, c.blocked]),
				[["shared", "invalid", "config"]],
			);
			const list = envelopeOf(yield* run(sandbox, ["bundles", "--format", "json"]));
			assert.strictEqual(list.checkouts[0]?.state, "invalid");
		}),
	);
});

describe("okfit bundles: a repository at the path of a submodule that is not initialised", () => {
	it.effect("mount and update skip it, run no hook, change nothing and say how to initialise it by hand", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const shared = yield* makeRemote(remotesDir(sandbox), remoteFiles("patterns"), { name: "shared" });
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [{ name: "shared", url: shared.url, path: "bundles/shared", kind: "submodule" }]),
			);
			assert.strictEqual((yield* run(sandbox, ["bundles", "mount"])).exitCode, 0);
			git(sandbox.cwd, ["commit", "-qm", "mount shared"]);
			// The consumer's fresh clone registers the submodule without initialising it; somebody cloned one by hand there.
			const fresh = join(dirname(sandbox.cwd), "fresh");
			git(dirname(sandbox.cwd), ["clone", "-q", sandbox.cwd, fresh]);
			const at = join(fresh, "bundles", "shared");
			yield* Effect.promise(() => mkdir(join(fresh, "bundles"), { recursive: true }));
			git(fresh, ["clone", "-q", shared.url, at]);
			git(at, ["checkout", "-q", "-b", "mywork"]);
			yield* Effect.promise(() => writeFile(join(at, "mine.md"), "mine\n"));
			git(at, ["add", "mine.md"]);
			git(at, ["commit", "-qm", "my work"]);
			const marker = join(dirname(sandbox.cwd), "post-checkout.marker");
			const hook = join(at, ".git", "hooks", "post-checkout");
			yield* Effect.promise(async () => {
				await mkdir(dirname(hook), { recursive: true });
				await writeFile(hook, `#!/bin/sh\nprintf ran >> '${marker}'\n`);
				await chmod(hook, 0o755);
			});
			const there: Sandbox = { ...sandbox, cwd: fresh };
			const before = {
				checkout: yield* Effect.promise(() => checkoutState(at)),
				index: git(fresh, ["ls-files", "-s"]),
			};

			const list = yield* run(there, ["bundles"]);
			assert.strictEqual(list.exitCode, 0, list.stderr);
			assert.deepStrictEqual(linesOf(list.stdout), [
				"shared  github.com/acme/shared  bundles/shared  submodule  read-write",
				"  present, on branch mywork (follows main), 1 ahead of origin/main as last fetched",
				"  mount will skip it: a repository is already at the path but the submodule is not initialised",
				"  bundles: patterns (present)",
			]);

			for (const verb of ["mount", "update"] as const) {
				const out = yield* run(there, ["bundles", verb]);
				assert.strictEqual(out.exitCode, 0, out.stderr);
				assert.strictEqual(
					linesOf(out.stdout)[0],
					"skipped shared: a repository is already at the path but the submodule is not initialised (run `git submodule init -- bundles/shared` yourself if this repository is the one you want)",
				);
				const json = envelopeOf(yield* run(there, ["bundles", verb, "--format", "json"]));
				assert.strictEqual(json.exit_code, 0);
				assert.strictEqual(json.checkouts[0]?.action, "skipped");
				assert.strictEqual(json.checkouts[0]?.reason, "not-initialized");
				assert.strictEqual(json.checkouts[0]?.git?.not_initialized, true);
			}
			assert.isFalse(existsSync(marker), "no hook ran");
			assert.deepStrictEqual(
				{ checkout: yield* Effect.promise(() => checkoutState(at)), index: git(fresh, ["ls-files", "-s"]) },
				before,
				"HEAD, branch, status, tree and the consumer's index are as they were",
			);
			assert.strictEqual(git(at, ["rev-parse", "--abbrev-ref", "HEAD"]), "mywork");
			// The control: raw git runs the hook.
			git(fresh, ["submodule", "update", "--init", "--", "bundles/shared"]);
			assert.isTrue(existsSync(marker), "control: raw git ran the hook");
		}),
	);
});

describe("okfit bundles: a repository at a submodule path the project does not register", () => {
	it.effect("mount and update never adopt it, whatever state it is in, and say how to add it by hand", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const shared = yield* makeRemote(remotesDir(sandbox), remoteFiles("patterns"), { name: "shared" });
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [{ name: "shared", url: shared.url, path: "bundles/shared", kind: "submodule" }]),
			);
			const at = join(sandbox.cwd, "bundles", "shared");
			yield* Effect.promise(() => mkdir(join(sandbox.cwd, "bundles"), { recursive: true }));
			git(sandbox.cwd, ["clone", "-q", shared.url, at]);
			git(at, ["checkout", "-q", "-b", "wip"]);
			yield* Effect.promise(() => writeFile(join(at, "mine.md"), "mine\n"));
			git(at, ["add", "mine.md"]);
			git(at, ["commit", "-qm", "unpublished"]);
			yield* Effect.promise(() => writeFile(join(at, "dirty.md"), "dirty\n"));
			const before = {
				checkout: yield* Effect.promise(() => checkoutState(at)),
				index: git(sandbox.cwd, ["ls-files", "-s"]),
				status: git(sandbox.cwd, ["status", "--porcelain"]),
			};
			const list = yield* run(sandbox, ["bundles"]);
			assert.include(
				linesOf(list.stdout),
				"  mount will skip it: a repository is already at the path and the project does not register it as a submodule",
			);
			for (const verb of ["mount", "update"] as const) {
				const out = yield* run(sandbox, ["bundles", verb]);
				assert.strictEqual(out.exitCode, 0, out.stderr);
				assert.strictEqual(
					linesOf(out.stdout)[0],
					`skipped shared: a repository is already at the path and the project does not register it as a submodule (run \`git submodule add ${shared.url} bundles/shared\` yourself if it is the one you want)`,
				);
			}
			assert.deepStrictEqual(
				{
					checkout: yield* Effect.promise(() => checkoutState(at)),
					index: git(sandbox.cwd, ["ls-files", "-s"]),
					status: git(sandbox.cwd, ["status", "--porcelain"]),
				},
				before,
			);
			assert.isFalse(existsSync(join(sandbox.cwd, ".gitmodules")));
		}),
	);
});

describe("okfit bundles: a set that cannot exist after the write", () => {
	/** Two remotes that each hold a bundle named `plan`: once both are mounted the set has a duplicate bundle name. */
	const twoPlans = (sandbox: Sandbox, second: Record<string, string> = remoteFiles("plan")) =>
		Effect.gen(function* () {
			const a = yield* makeRemote(remotesDir(sandbox), remoteFiles("plan"), { name: "alpha" });
			const b = yield* makeRemote(remotesDir(sandbox), second, { name: "beta" });
			return { a, b };
		});

	const DUPLICATE = 'bundle name "plan" is declared more than once';
	const TAIL = "the checkouts above were changed on disk; fix the config and run okfit bundles again";

	/** Two clones declared, each remote holding `plan`: unmounted, the set resolves. */
	const unmounted = () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const { a, b } = yield* twoPlans(sandbox);
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [
					{ name: "alpha", url: a.url, path: "co/alpha", kind: "clone" },
					{ name: "beta", url: b.url, path: "co/beta", kind: "clone" },
				]),
			);
			return sandbox;
		});

	it.effect("mount: the write is reported, the resolve error follows on stderr, exit 64", () =>
		Effect.gen(function* () {
			const sandbox = yield* unmounted();
			// control: before the write the set resolves, and the list works
			const control = yield* run(sandbox, ["bundles"]);
			assert.strictEqual(control.exitCode, 0, control.stderr);

			const mount = yield* run(sandbox, ["bundles", "mount"]);
			assert.strictEqual(mount.exitCode, 64, mount.stderr);
			assert.deepStrictEqual(linesOf(mount.stdout), [
				"cloned alpha",
				"alpha  github.com/acme/alpha  co/alpha  clone  read-write",
				"  present, up to date with origin/main",
				"cloned beta",
				"beta  github.com/acme/beta  co/beta  clone  read-write",
				"  present, up to date with origin/main",
			]);
			const stderr = linesOf(mount.stderr);
			assert.isTrue(stderr[0]?.startsWith(`error: ${DUPLICATE}`), mount.stderr);
			assert.include(
				stderr,
				'hint: checkouts alpha and beta each hold a bundle named "plan"; set bundles = [...] on one of them to take only the bundles you want',
			);
			assert.strictEqual(stderr.at(-1), TAIL);
			// the checkouts really are on disk
			assert.strictEqual(git(join(sandbox.cwd, "co", "alpha"), ["rev-parse", "--is-inside-work-tree"]), "true");
			assert.strictEqual(git(join(sandbox.cwd, "co", "beta"), ["rev-parse", "--is-inside-work-tree"]), "true");

			// the list fails whole (slice 1's rule), with the same hint naming the two declarations
			const list = yield* run(sandbox, ["bundles"]);
			assert.strictEqual(list.exitCode, 64);
			assert.strictEqual(list.stdout, "");
			assert.isTrue(list.stderr.includes(DUPLICATE) && list.stderr.includes("hint: "), list.stderr);
			const listJson = yield* run(sandbox, ["bundles", "--format", "json"]);
			assert.strictEqual(listJson.exitCode, 64);
			assert.strictEqual((JSON.parse(listJson.stdout) as { exit_code: number }).exit_code, 64);
		}),
	);

	it.effect("mount --format json: the envelope of the write, with set_error and exit_code 64", () =>
		Effect.gen(function* () {
			const sandbox = yield* unmounted();
			const json = yield* run(sandbox, ["bundles", "mount", "--format", "json"]);
			assert.strictEqual(json.exitCode, 64, json.stderr);
			assert.strictEqual(json.stdout.trimEnd().split("\n").length, 1);
			const envelope = envelopeOf(json);
			assert.strictEqual(envelope.exit_code, 64);
			assert.include(envelope.set_error ?? "", DUPLICATE);
			assert.deepStrictEqual(
				envelope.checkouts.map((c) => [c.name, c.state, c.action, c.bundles.length]),
				[
					["alpha", "present", "cloned", 0],
					["beta", "present", "cloned", 0],
				],
			);
		}),
	);

	/** `alpha` mounted with `plan`; `beta` mounted with `other`, then its remote gains a `plan` bundle. */
	const brewing = () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const { a, b } = yield* twoPlans(sandbox, remoteFiles("other"));
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [
					{ name: "alpha", url: a.url, path: "co/alpha", kind: "clone" },
					{ name: "beta", url: b.url, path: "co/beta", kind: "clone" },
				]),
			);
			assert.strictEqual((yield* run(sandbox, ["bundles", "mount"])).exitCode, 0);
			const next = yield* b.push(
				{ "plan/okfit.toml": OWN_CONFIG, "plan/index.md": "# Index\n", "plan/a.md": note() },
				"adds plan",
			);
			return { sandbox, next };
		});

	it.effect("update: a fast-forward that brings in the clashing bundle is still reported", () =>
		Effect.gen(function* () {
			const { sandbox, next } = yield* brewing();
			const update = yield* run(sandbox, ["bundles", "update"]);
			assert.strictEqual(update.exitCode, 64, update.stderr);
			assert.include(linesOf(update.stdout), "updated beta (fast-forwarded)");
			assert.include(linesOf(update.stdout), "unchanged alpha");
			assert.strictEqual(git(join(sandbox.cwd, "co", "beta"), ["rev-parse", "HEAD"]), next);
			const stderr = linesOf(update.stderr);
			assert.isTrue(stderr[0]?.startsWith(`error: ${DUPLICATE}`), update.stderr);
			assert.strictEqual(stderr.at(-1), TAIL);
		}),
	);

	it.effect("update --format json: set_error and exit_code 64 beside the fast-forward", () =>
		Effect.gen(function* () {
			const { sandbox } = yield* brewing();
			const json = yield* run(sandbox, ["bundles", "update", "--format", "json"]);
			assert.strictEqual(json.exitCode, 64, json.stderr);
			const envelope = envelopeOf(json);
			assert.strictEqual(envelope.exit_code, 64);
			assert.include(envelope.set_error ?? "", DUPLICATE);
			assert.strictEqual(envelope.checkouts.find((c) => c.name === "beta")?.action, "fast-forwarded");
		}),
	);

	it.effect("add: the `added` line, the mount's outcome and the error all print, exit 64", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const { a, b } = yield* twoPlans(sandbox);
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [{ name: "alpha", url: a.url, path: "co/alpha", kind: "clone" }]),
			);
			assert.strictEqual((yield* run(sandbox, ["bundles", "mount"])).exitCode, 0);

			const added = yield* run(sandbox, [
				"bundles",
				"add",
				"acme/beta",
				"--kind",
				"clone",
				"--path",
				"co/beta",
				"--url",
				b.url,
			]);
			assert.strictEqual(added.exitCode, 64, added.stderr);
			assert.deepStrictEqual(linesOf(added.stdout).slice(0, 2), ["added checkout beta to okfit.toml", "cloned beta"]);
			assert.isTrue(linesOf(added.stderr)[0]?.startsWith(`error: ${DUPLICATE}`), added.stderr);
			assert.strictEqual(linesOf(added.stderr).at(-1), TAIL);
			assert.strictEqual(git(join(sandbox.cwd, "co", "beta"), ["rev-parse", "--is-inside-work-tree"]), "true");
		}),
	);
});

describe("okfit bundles: git cannot be asked about the project's own repository", () => {
	it.effect(
		"is exit 1 with git's message on stderr, and a JSON error envelope with exit_code 1, for every command",
		() =>
			Effect.gen(function* () {
				const sandbox = yield* sandboxOf();
				const a = yield* makeRemote(remotesDir(sandbox), remoteFiles("a"), { name: "alpha" });
				yield* Effect.promise(() =>
					writeConsumer(sandbox, [{ name: "alpha", url: a.url, path: "co/alpha", kind: "clone" }]),
				);
				// control: with the repository intact the same command works
				assert.strictEqual((yield* run(sandbox, ["bundles"])).exitCode, 0);
				// a `.git` file that points nowhere: git cannot tell whether this is a repository
				yield* Effect.promise(async () => {
					await rm(join(sandbox.cwd, ".git"), { recursive: true, force: true });
					await writeFile(join(sandbox.cwd, ".git"), "gitdir: /nonexistent/okfit-no-such-repo\n");
				});
				for (const args of [["bundles"], ["bundles", "mount"], ["bundles", "update"]]) {
					const text = yield* run(sandbox, args);
					const what = args.join(" ");
					assert.strictEqual(text.exitCode, 1, `${what}: ${text.stderr}`);
					assert.strictEqual(text.stdout, "", what);
					assert.isTrue(
						linesOf(text.stderr).every((line) => line.startsWith("error: ")),
						`${what}: ${text.stderr}`,
					);
					assert.include(text.stderr, "gitfile does not point to a valid repository", what);
					const json = yield* run(sandbox, [...args, "--format", "json"]);
					assert.strictEqual(json.exitCode, 1, `${what}: ${json.stderr}`);
					const envelope = JSON.parse(json.stdout) as { exit_code: number; error: { tag: string; message: string } };
					assert.strictEqual(envelope.exit_code, 1);
					assert.strictEqual(envelope.error.tag, "ProjectGitError");
					assert.include(envelope.error.message, "gitfile does not point to a valid repository");
					// git's own text ends in a newline; the message does not
					assert.isFalse(envelope.error.message.endsWith("\n"), JSON.stringify(envelope.error.message));
				}
				// nothing was cloned
				assert.isFalse(existsSync(join(sandbox.cwd, "co", "alpha")));
			}),
	);
});

describe("okfit bundles: a failure on one checkout is said in the text list", () => {
	/** A mounted clone whose remote now advertises a ref that names no object: a fetch fails as a git error, not a refusal. */
	const corrupt = () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const bad = yield* makeRemote(remotesDir(sandbox), remoteFiles("bad"), { name: "bad" });
			const ok = yield* makeRemote(remotesDir(sandbox), remoteFiles("ok"), { name: "ok" });
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [
					{ name: "bad", url: bad.url, path: "co/bad", kind: "clone" },
					{ name: "ok", url: ok.url, path: "co/ok", kind: "clone" },
				]),
			);
			assert.strictEqual((yield* run(sandbox, ["bundles", "mount"])).exitCode, 0);
			yield* Effect.promise(() =>
				writeFile(join(bad.path, "refs", "heads", "main"), "0000000000000000000000000000000000000001\n"),
			);
			return sandbox;
		});

	it.effect(
		"`bundles --fetch` prints `failed <name>: <git's line>` above the row, exits 1, and the other row is still fine",
		() =>
			Effect.gen(function* () {
				const sandbox = yield* corrupt();
				const list = yield* run(sandbox, ["bundles", "--fetch"]);
				assert.strictEqual(list.exitCode, 1, list.stderr);
				const lines = linesOf(list.stdout);
				const failed = lines.findIndex((line) => line.startsWith("failed bad: "));
				assert.isAtLeast(failed, 0, list.stdout);
				assert.include(lines[failed] ?? "", "fatal: git upload-pack: not our ref");
				assert.isTrue((lines[failed + 1] ?? "").startsWith("bad  github.com/acme/bad  co/bad  clone"), list.stdout);
				assert.isFalse(lines.some((line) => line.startsWith("failed ok")));
				assert.include(lines, "  present, up to date with origin/main");
				// control: without --fetch nothing is attempted, so nothing failed and the exit is 0
				const plain = yield* run(sandbox, ["bundles"]);
				assert.strictEqual(plain.exitCode, 0, plain.stderr);
				assert.isFalse(plain.stdout.includes("failed"));
				// and the JSON said so already
				const json = envelopeOf(yield* run(sandbox, ["bundles", "--fetch", "--format", "json"]));
				assert.strictEqual(json.exit_code, 1);
				assert.include(json.checkouts[0]?.error ?? "", "not our ref");
			}),
	);

	it.effect("`update` says the same line", () =>
		Effect.gen(function* () {
			const sandbox = yield* corrupt();
			const update = yield* run(sandbox, ["bundles", "update"]);
			assert.strictEqual(update.exitCode, 1, update.stderr);
			assert.isTrue(
				linesOf(update.stdout).some((line) => line.startsWith("failed bad: ")),
				update.stdout,
			);
			assert.include(linesOf(update.stdout), "unchanged ok");
		}),
	);
});

describe("okfit bundles update: something that is not mounted", () => {
	it.effect("says `not mounted` with what to run, exits 0 and writes nothing", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const a = yield* makeRemote(remotesDir(sandbox), remoteFiles("a"), { name: "a" });
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [{ name: "alpha", url: a.url, path: "co/alpha", kind: "clone" }]),
			);
			const before = yield* Effect.promise(() => snapshot(sandbox.cwd));
			const update = yield* run(sandbox, ["bundles", "update"]);
			assert.strictEqual(update.exitCode, 0, update.stderr);
			assert.deepStrictEqual(linesOf(update.stdout), [
				"skipped alpha: not mounted (run okfit bundles mount alpha)",
				"alpha  github.com/acme/alpha  co/alpha  clone  read-write",
				"  missing",
			]);
			assert.isFalse(existsSync(join(sandbox.cwd, "co", "alpha")));
			assert.deepStrictEqual(yield* Effect.promise(() => snapshot(sandbox.cwd)), before);
			const json = envelopeOf(yield* run(sandbox, ["bundles", "update", "--format", "json"]));
			assert.strictEqual(json.exit_code, 0);
			assert.strictEqual(json.checkouts[0]?.reason, "not-mounted");
			assert.strictEqual(json.checkouts[0]?.action, "skipped");
			// control: a directory of other things is still the other reason, with its own words
			yield* Effect.promise(async () => {
				await mkdir(join(sandbox.cwd, "co", "alpha"), { recursive: true });
				await writeFile(join(sandbox.cwd, "co", "alpha", "mine.md"), "mine");
			});
			const other = yield* run(sandbox, ["bundles", "update"]);
			assert.strictEqual(other.exitCode, 0, other.stderr);
			assert.include(other.stdout, "skipped alpha: the directory exists but is not a git repository");
		}),
	);
});

describe("okfit bundles: a checkout with no commits", () => {
	it.effect("reads `no commits yet`", () =>
		Effect.gen(function* () {
			const sandbox = yield* sandboxOf();
			const a = yield* makeRemote(remotesDir(sandbox), remoteFiles("a"), { name: "a" });
			yield* Effect.promise(() =>
				writeConsumer(sandbox, [{ name: "alpha", url: a.url, path: "co/alpha", kind: "clone" }]),
			);
			yield* Effect.promise(() => mkdir(join(sandbox.cwd, "co", "alpha"), { recursive: true }));
			git(join(sandbox.cwd, "co", "alpha"), ["init", "-q", "-b", "main"]);
			const list = yield* run(sandbox, ["bundles"]);
			assert.strictEqual(list.exitCode, 0, list.stderr);
			assert.include(linesOf(list.stdout), "  present, no commits yet");
		}),
	);
});

describe("okfit: prototype-named keys in the config are ordinary names", () => {
	const tables: ReadonlyArray<readonly [string, string, string]> = [
		["checkout", "constructor", '[checkouts.constructor]\nrepo = "o/r"\npath = "x"\n'],
		["checkout", "prototype", '[checkouts.prototype]\nrepo = "o/r"\npath = "x"\n'],
		["bundle", "prototype", '[bundles.prototype]\npath = "x"\n'],
		["reference", "constructor", '[references.constructor]\nrepo = "o/r"\n'],
		["tag", "prototype", '[tags.prototype]\ndescription = "d"\n'],
	];
	for (const [kind, name, table] of tables) {
		it.effect(`${kind} ${name}: accepted by bundles and validate (never exit 64), with and without a local file`, () =>
			Effect.gen(function* () {
				const sandbox = yield* sandboxOf();
				yield* Effect.promise(async () => {
					await mkdir(join(sandbox.cwd, "okf"), { recursive: true });
					await writeFile(join(sandbox.cwd, "okf", "index.md"), "# Index\n");
					await writeFile(join(sandbox.cwd, "okfit.toml"), `[bundle]\npath = "okf"\nprofile = "none"\n\n${table}`);
				});
				for (const withLocal of [false, true]) {
					if (withLocal) yield* Effect.promise(() => writeFile(join(sandbox.cwd, "okfit.local.toml"), ""));
					for (const args of [["bundles"], ["validate"], ["bundles", "--format", "json"]]) {
						const result = yield* run(sandbox, args);
						const what = `${args.join(" ")} (local file: ${String(withLocal)})`;
						assert.notStrictEqual(result.exitCode, 64, `${what}: ${result.stderr}`);
						assert.notInclude(result.stderr, "cannot be used for", what);
						if (kind === "checkout" && args.includes("json")) {
							const envelope = JSON.parse(result.stdout) as { checkouts: ReadonlyArray<{ name: string }> };
							assert.deepStrictEqual(
								envelope.checkouts.map((c) => c.name),
								[name],
								what,
							);
						}
					}
				}
			}),
		);
	}
});
