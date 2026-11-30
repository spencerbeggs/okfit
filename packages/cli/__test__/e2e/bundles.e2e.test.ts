// `okfit bundles`, `bundles mount` and `bundles update` against the built bin, real git and `file://` remotes in
// temp directories outside the repository, under an isolated git environment: no network, no host git config.

import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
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
				"private  github.com/acme/private  private  clone  read-write  (local config)",
				"  present, up to date with origin/main",
				"  bundles: plan (present)",
				"mounted shared (added)",
				"shared  github.com/acme/shared  bundles/shared  submodule  read-write",
				"  present, up to date with origin/main",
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

				const fetched = yield* run(sandbox, ["bundles", "--fetch"]);
				assert.strictEqual(fetched.exitCode, 0, fetched.stderr);
				assert.include(linesOf(fetched.stdout), "  present, pinned commit is behind origin/main by 1");
				const asJson = envelopeOf(yield* run(sandbox, ["bundles", "--fetch", "--format", "json"]));
				assert.strictEqual(asJson.checkouts[0]?.git?.behind, 1);
				assert.deepStrictEqual(asJson.checkouts[0]?.git?.pin, { commit: pin, moved: false });

				const updated = yield* run(sandbox, ["bundles", "update"]);
				assert.strictEqual(updated.exitCode, 0, updated.stderr);
				assert.strictEqual(linesOf(updated.stdout)[0], "updated shared (pin moved; staged, not committed)");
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
			assert.include(lines, "  present, up to date with origin/main, uncommitted changes: dirty/a.md");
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
			assert.isTrue(lines.some((line) => line.startsWith("  unavailable: ")));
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
		"a submodule outside the project is a config error (64) for mount, and a named invalid row (1) for the list",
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
				assert.strictEqual(named.exitCode, 1, named.stderr);
				const namedJson = yield* run(sandbox, ["bundles", "outer", "--format", "json"]);
				assert.strictEqual(namedJson.exitCode, 1);
				const envelope = envelopeOf(namedJson);
				assert.strictEqual(envelope.exit_code, 1);
				assert.strictEqual(envelope.checkouts[0]?.state, "invalid");
				assert.strictEqual(envelope.checkouts[0]?.reason, "config");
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
					assert.strictEqual(result.exitCode, 0, `${what}: ${result.stderr}`);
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
				// naming the invalid checkout is exit 1 and still runs nothing there
				const { result, spawns } = yield* tracer.traced(sandbox, ["bundles", "mount", "inner"]);
				assert.strictEqual(result.exitCode, 1, result.stderr);
				assert.isFalse(touches(spawns, outside));
				assert.isFalse(touches(spawns, innerPath));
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
			yield* Effect.promise(() => rm(fileURLToPath(shared.url), { recursive: true, force: true }));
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
				const added = yield* run(sandbox, ["bundles", "add", "acme/shared", "--url", shared.url]);
				assert.strictEqual(added.exitCode, 64, `${added.stdout}${added.stderr}`);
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
});
