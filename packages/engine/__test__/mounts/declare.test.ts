// `declareCheckoutText` (pure), the confined write, and the validation that runs before it, over real temp directories.

import { existsSync, symlinkSync } from "node:fs";
import { mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import type { Git } from "@effected/git";
import type { CheckoutDeclaration, MountPlumbing } from "@okfit/engine";
import {
	CheckoutConfigChangedError,
	DeclareCheckoutError,
	declareCheckoutText,
	readDeclaringConfig,
	validateDeclaration,
	writeDeclaredConfig,
} from "@okfit/engine";
import type { Path } from "effect";
import { Effect, FileSystem, Layer, Option, Result } from "effect";
import { initRepo, withDir } from "../utils/git.js";
import { GitAndPlatform, recordingMounts } from "../utils/mountRun.js";
import { resolvedAt, setAt, writeTree } from "../utils/set.js";

const declaration = (over: Partial<CheckoutDeclaration> = {}): CheckoutDeclaration => ({
	name: "shared",
	repo: "acme/shared",
	url: Option.none(),
	path: "bundles/shared",
	kind: "submodule",
	branch: Option.none(),
	bundles: Option.none(),
	access: Option.none(),
	purpose: Option.none(),
	...over,
});

const TABLE = '[checkouts.shared]\nrepo = "acme/shared"\npath = "bundles/shared"\nkind = "submodule"\n';

const ok = (text: string, over: Partial<CheckoutDeclaration> = {}): string => {
	const result = declareCheckoutText(text, declaration(over));
	if (Result.isFailure(result)) throw new Error(`refused: ${result.failure.message}`);
	return result.success;
};

const refusal = (text: string, over: Partial<CheckoutDeclaration> = {}): DeclareCheckoutError => {
	const result = declareCheckoutText(text, declaration(over));
	if (Result.isSuccess(result)) throw new Error(`expected a refusal, got ${JSON.stringify(result.success)}`);
	return result.failure;
};

describe("declareCheckoutText: placement and bytes", () => {
	it("an empty text becomes the table alone", () => {
		assert.strictEqual(ok(""), TABLE);
	});

	it("appends at the end after one blank line and keeps every byte before it", () => {
		const old = '# top comment\nrepo = "acme/app" # inline\n\n[bundle]\npath = "okf"\n';
		const next = ok(old);
		assert.strictEqual(next, `${old}\n${TABLE}`);
		assert.isTrue(next.startsWith(old));
	});

	it("does not add a second blank line when the text already ends with one", () => {
		const old = '[bundle]\npath = "okf"\n\n';
		assert.strictEqual(ok(old), `${old}${TABLE}`);
	});

	it("a trailing comment at the end of the file stays above the table", () => {
		const old = '[bundle]\npath = "okf"\n# the end\n';
		assert.strictEqual(ok(old), `${old}\n${TABLE}`);
	});

	it("a file without a final newline gets one before the blank line", () => {
		assert.strictEqual(ok('[bundle]\npath = "okf"'), `[bundle]\npath = "okf"\n\n${TABLE}`);
	});

	it("goes after the last [checkouts.*] table and before the table that follows it", () => {
		const old =
			'[checkouts.a]\nrepo = "o/a"\npath = "a"\n\n[checkouts.b]\nrepo = "o/b"\npath = "b"\n\n# about references\n[references.x]\nrepo = "o/x"\n';
		const next = ok(old);
		const at = old.indexOf("\n# about references");
		assert.strictEqual(next, `${old.slice(0, at)}\n${TABLE}${old.slice(at)}`);
		// Removing the inserted block gives the old text back byte for byte.
		assert.strictEqual(next.replace(`\n${TABLE}`, ""), old);
	});

	it("keeps a leading byte order mark and writes none of its own", () => {
		const old = '﻿[bundle]\npath = "okf"\n';
		const next = ok(old);
		assert.isTrue(next.startsWith("﻿[bundle]"));
		assert.strictEqual(next.indexOf("﻿", 1), -1);
		assert.strictEqual(next, `${old}\n${TABLE}`);
	});

	it("keeps CRLF line endings: no bare LF is added", () => {
		const old = '[bundle]\r\npath = "okf"\r\n';
		const next = ok(old);
		assert.strictEqual(next, `${old}\r\n${TABLE.replaceAll("\n", "\r\n")}`);
		assert.strictEqual(next.replaceAll("\r\n", "").includes("\n"), false);
	});

	it("keeps CRLF in a file with no final newline", () => {
		const next = ok('[bundle]\r\npath = "okf"');
		assert.strictEqual(next, `[bundle]\r\npath = "okf"\r\n\r\n${TABLE.replaceAll("\n", "\r\n")}`);
	});

	it("a mostly-LF file with one CRLF line stays LF", () => {
		const next = ok("a = 1\nb = 2\r\nc = 3\nd = 4\n");
		assert.isFalse(next.slice("a = 1\nb = 2\r\nc = 3\nd = 4\n".length).includes("\r"));
	});
});

describe("declareCheckoutText: the written keys", () => {
	it("writes keys in the order repo, url, path, kind, branch, bundles, access, purpose and omits absent ones", () => {
		const next = ok("", {
			url: Option.some("file:///srv/shared.git"),
			branch: Option.some("main"),
			bundles: Option.some(["patterns", "kit"]),
			access: Option.some("read"),
			purpose: Option.some("Shared patterns"),
		});
		assert.strictEqual(
			next,
			[
				"[checkouts.shared]",
				'repo = "acme/shared"',
				'url = "file:///srv/shared.git"',
				'path = "bundles/shared"',
				'kind = "submodule"',
				'branch = "main"',
				'bundles = ["patterns", "kit"]',
				'access = "read"',
				'purpose = "Shared patterns"',
				"",
			].join("\n"),
		);
	});

	it("escapes quotes, a backslash, control characters and keeps non-ASCII as written, and the value reads back", () => {
		const purpose = 'say "hi" \\ café 日本 \t tab\nnewline \u0007';
		const next = ok("", { purpose: Option.some(purpose) });
		assert.include(next, String.raw`purpose = "say \"hi\" \\ café 日本 \t tab\nnewline \u0007"`);
	});

	it("refuses a value that holds a lone surrogate", () => {
		assert.strictEqual(refusal("", { purpose: Option.some("a\uD800b") }).code, "value-invalid");
	});
});

describe("declareCheckoutText: layouts and refusals", () => {
	it("an existing [checkouts] parent table keeps its inline entries and takes the new header after it", () => {
		const old = '[checkouts]\nx = { repo = "o/x", path = "p" }\n';
		assert.strictEqual(ok(old), `${old}\n${TABLE}`);
	});

	it("a dotted checkouts.x.* layout is handled: the new table follows it", () => {
		const old = 'checkouts.x.repo = "o/x"\ncheckouts.x.path = "p"\n';
		assert.strictEqual(ok(old), `${old}\n${TABLE}`);
	});

	it("an inline checkouts table cannot take a header: refused, layout-unsupported", () => {
		const error = refusal('checkouts = { x = { repo = "o/x", path = "p" } }\n');
		assert.strictEqual(error.code, "layout-unsupported");
		assert.strictEqual(error._tag, "DeclareCheckoutError");
	});

	it("text that is not TOML is refused as config-unparseable", () => {
		assert.strictEqual(refusal("this is = = not toml\n").code, "config-unparseable");
	});

	it("a name already in the file is refused as name-exists", () => {
		const error = refusal('[checkouts.shared]\nrepo = "o/s"\npath = "p"\n');
		assert.strictEqual(error.code, "name-exists");
	});
});

const GitLayer = GitAndPlatform;

/** Runs `effect` with the recording plumbing (no git writes) over the real Git and platform. */
const provided = <A, E>(effect: Effect.Effect<A, E, MountPlumbing | Git | FileSystem.FileSystem | Path.Path>) =>
	effect.pipe(Effect.provide(Layer.mergeAll(recordingMounts().layer, GitLayer)));

const PROJECT = '[bundle]\npath = "okf"\nprofile = "none"\n';

describe("the write", () => {
	it.effect("creates an absent file, replaces a present one, and reads back what it wrote", () =>
		withDir("okfit-declare-", (dir) =>
			Effect.gen(function* () {
				const file = join(dir, "okfit.local.toml");
				const absent = yield* readDeclaringConfig(file);
				assert.isTrue(Option.isNone(absent));
				yield* writeDeclaredConfig({ file, expected: absent, next: TABLE });
				assert.strictEqual(yield* Effect.promise(() => readFile(file, "utf8")), TABLE);
				const present = yield* readDeclaringConfig(file);
				assert.deepStrictEqual(present, Option.some(TABLE));
				yield* writeDeclaredConfig({ file, expected: present, next: `${TABLE}\n# more\n` });
				assert.strictEqual(yield* Effect.promise(() => readFile(file, "utf8")), `${TABLE}\n# more\n`);
				// no temp file is left behind
				assert.deepStrictEqual(yield* Effect.promise(() => readdir(dir)), ["okfit.local.toml"]);
			}).pipe(Effect.provide(GitLayer)),
		),
	);

	it.effect("a file that changed since it was read is not written: CheckoutConfigChangedError", () =>
		withDir("okfit-declare-", (dir) =>
			Effect.gen(function* () {
				const file = join(dir, "okfit.toml");
				yield* Effect.promise(() => writeFile(file, PROJECT));
				const expected = yield* readDeclaringConfig(file);
				yield* Effect.promise(() => writeFile(file, `${PROJECT}# someone else\n`));
				const error = yield* Effect.flip(writeDeclaredConfig({ file, expected, next: `${PROJECT}${TABLE}` }));
				assert.instanceOf(error, CheckoutConfigChangedError);
				assert.strictEqual(yield* Effect.promise(() => readFile(file, "utf8")), `${PROJECT}# someone else\n`);
			}).pipe(Effect.provide(GitLayer)),
		),
	);

	it.effect("a file that appeared since it was found absent is not overwritten", () =>
		withDir("okfit-declare-", (dir) =>
			Effect.gen(function* () {
				const file = join(dir, "okfit.local.toml");
				yield* Effect.promise(() => writeFile(file, "# new\n"));
				const error = yield* Effect.flip(writeDeclaredConfig({ file, expected: Option.none(), next: TABLE }));
				assert.instanceOf(error, CheckoutConfigChangedError);
				assert.strictEqual(yield* Effect.promise(() => readFile(file, "utf8")), "# new\n");
			}).pipe(Effect.provide(GitLayer)),
		),
	);

	it.effect(
		"a config path that is a link is refused (config-link) on the read and on the write, and nothing is written",
		() =>
			withDir("okfit-declare-", (dir) =>
				Effect.gen(function* () {
					yield* Effect.promise(async () => {
						await mkdir(join(dir, "outside"));
						await mkdir(join(dir, "project"));
						await writeFile(join(dir, "outside", "real.toml"), PROJECT);
						await symlink(join(dir, "outside", "real.toml"), join(dir, "project", "okfit.toml"));
					});
					const file = join(dir, "project", "okfit.toml");
					const read = yield* Effect.flip(readDeclaringConfig(file));
					assert.instanceOf(read, DeclareCheckoutError);
					const write = yield* Effect.flip(
						writeDeclaredConfig({ file, expected: Option.some(PROJECT), next: `${PROJECT}${TABLE}` }),
					);
					assert.instanceOf(write, DeclareCheckoutError);
					if (write instanceof DeclareCheckoutError) assert.strictEqual(write.code, "config-link");
					assert.strictEqual(yield* Effect.promise(() => readFile(join(dir, "outside", "real.toml"), "utf8")), PROJECT);
				}).pipe(Effect.provide(GitLayer)),
			),
	);
});

describe("the write's own confinement", () => {
	it.effect(
		"a link that appears between the re-read and the write is refused by the write, and nothing lands behind it",
		() =>
			withDir("okfit-declare-", (dir) =>
				Effect.gen(function* () {
					const file = join(dir, "project", "okfit.local.toml");
					const outside = join(dir, "outside.toml");
					yield* Effect.promise(() => mkdir(join(dir, "project")));
					const base = yield* FileSystem.FileSystem;
					// The file is absent at the re-read; the link is put there the moment that read has answered, before the write begins.
					const swapping = new Proxy(base, {
						get: (target, key, receiver) => {
							const value = Reflect.get(target, key, receiver);
							if (key !== "readFile" || typeof value !== "function") return value;
							return (...args: Array<unknown>) =>
								Effect.ensuring(
									(value as (...a: Array<unknown>) => Effect.Effect<unknown>).apply(target, args),
									Effect.sync(() => symlinkSync(outside, file)),
								);
						},
					});
					const error = yield* Effect.flip(writeDeclaredConfig({ file, expected: Option.none(), next: TABLE })).pipe(
						Effect.provideService(FileSystem.FileSystem, swapping),
					);
					assert.instanceOf(error, DeclareCheckoutError);
					if (error instanceof DeclareCheckoutError) assert.strictEqual(error.code, "config-link");
					assert.isFalse(existsSync(outside), "nothing was written through the link");
				}).pipe(Effect.provide(GitLayer)),
			),
	);
});

describe("validateDeclaration: refusals leave a config the engine would accept untouched", () => {
	const validate = (dir: string, over: Partial<CheckoutDeclaration>, local = false) =>
		Effect.gen(function* () {
			const resolved = yield* resolvedAt(dir);
			return yield* validateDeclaration({ resolved, declaration: declaration(over), local });
		});

	const refusalOf = (dir: string, over: Partial<CheckoutDeclaration>, local = false) =>
		provided(validate(dir, over, local)).pipe(Effect.flip);

	it.effect("a valid declaration passes", () =>
		withDir("okfit-declare-", (dir) =>
			Effect.gen(function* () {
				initRepo(dir);
				yield* writeTree(dir, { "okfit.toml": PROJECT });
				yield* provided(validate(dir, {}));
			}),
		),
	);

	it.effect("__proto__, a one-letter name, an upper-case name and a URL scheme fail the name rule", () =>
		withDir("okfit-declare-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, { "okfit.toml": PROJECT });
				for (const name of ["__proto__", "constructor_", "x", "My.Repo", "file", "http"]) {
					const error = yield* refusalOf(dir, { name });
					assert.instanceOf(error, DeclareCheckoutError);
					if (error instanceof DeclareCheckoutError) assert.strictEqual(error.code, "name-invalid", name);
				}
			}),
		),
	);

	it.effect("add, mount and update are reserved names", () =>
		withDir("okfit-declare-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, { "okfit.toml": PROJECT });
				for (const name of ["add", "mount", "update"]) {
					const error = yield* refusalOf(dir, { name });
					if (error instanceof DeclareCheckoutError) assert.strictEqual(error.code, "name-reserved", name);
					else assert.fail("expected a DeclareCheckoutError");
				}
			}),
		),
	);

	it.effect("a name declared in the project file or in the local file is refused", () =>
		withDir("okfit-declare-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": `${PROJECT}\n[checkouts.shared]\nrepo = "o/s"\npath = "s"\nkind = "clone"\n`,
					"okfit.local.toml": '[checkouts.mine]\nrepo = "o/m"\npath = "m"\nkind = "clone"\n',
				});
				for (const [name, local] of [
					["shared", false],
					["shared", true],
					["mine", false],
					["mine", true],
				] as const) {
					const error = yield* refusalOf(dir, { name, kind: "clone" }, local);
					if (error instanceof DeclareCheckoutError)
						assert.strictEqual(error.code, "name-exists", `${name} ${String(local)}`);
					else assert.fail("expected a DeclareCheckoutError");
				}
			}),
		),
	);

	it.effect("a submodule cannot be declared in the local file", () =>
		withDir("okfit-declare-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, { "okfit.toml": PROJECT });
				const error = yield* refusalOf(dir, { kind: "submodule" }, true);
				assert.instanceOf(error, DeclareCheckoutError);
				if (error instanceof DeclareCheckoutError) {
					assert.strictEqual(error.code, "not-declarable");
					assert.include(error.message, "local config");
				}
			}),
		),
	);

	it.effect("a path under .git, inside another checkout, or inside the project's own bundle is refused", () =>
		withDir("okfit-declare-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": `${PROJECT}\n[checkouts.other]\nrepo = "o/o"\npath = "bundles/other"\nkind = "clone"\n`,
					"okf/index.md": "# i\n",
				});
				for (const path of [".git/modules/x", ".GIT /x", "bundles/other/inner", "okf/inner"]) {
					const error = yield* refusalOf(dir, { path, kind: "clone" });
					if (error instanceof DeclareCheckoutError) assert.strictEqual(error.code, "not-declarable", path);
					else assert.fail(`expected a DeclareCheckoutError for ${path}`);
				}
			}),
		),
	);

	it.effect("a clone that is, or contains, the project root is refused", () =>
		withDir("okfit-declare-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, { "okfit.toml": PROJECT });
				for (const path of [".", ".."]) {
					const error = yield* refusalOf(dir, { path, kind: "clone" });
					if (error instanceof DeclareCheckoutError) assert.strictEqual(error.code, "not-declarable", path);
					else assert.fail(`expected a DeclareCheckoutError for ${path}`);
				}
			}),
		),
	);

	it.effect(
		"a value the schema refuses (a branch with a space, a bad bundle name, a leading-dash url) is value-invalid",
		() =>
			withDir("okfit-declare-", (dir) =>
				Effect.gen(function* () {
					yield* writeTree(dir, { "okfit.toml": PROJECT });
					for (const over of [
						{ branch: Option.some("a b") },
						{ bundles: Option.some(["Bad Name"]) },
						{ url: Option.some("-oProxyCommand=x") },
						{ repo: "not a repo" },
						{ path: "a\nb" },
					] satisfies ReadonlyArray<Partial<CheckoutDeclaration>>) {
						const error = yield* refusalOf(dir, over);
						if (error instanceof DeclareCheckoutError)
							assert.strictEqual(error.code, "value-invalid", JSON.stringify(over));
						else assert.fail("expected a DeclareCheckoutError");
					}
				}),
			),
	);

	it.effect("validation writes nothing: the directory is byte-identical before and after a refusal", () =>
		withDir("okfit-declare-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, { "okfit.toml": PROJECT, "okf/index.md": "# i\n" });
				const before = yield* Effect.promise(() => readdir(dir, { recursive: true }));
				yield* refusalOf(dir, { path: "okf/inner", kind: "clone" });
				assert.deepStrictEqual(yield* Effect.promise(() => readdir(dir, { recursive: true })), before);
			}),
		),
	);
});

describe("round trip: declare, write, resolve", () => {
	it.effect("the written table resolves to the entry the declaration described", () =>
		withDir("okfit-declare-", (dir) =>
			Effect.gen(function* () {
				const file = join(dir, "okfit.toml");
				yield* writeTree(dir, { "okfit.toml": PROJECT });
				const text = yield* readDeclaringConfig(file).pipe(Effect.provide(GitLayer));
				const next = ok(Option.getOrThrow(text), {
					bundles: Option.some(["patterns"]),
					access: Option.some("read"),
					purpose: Option.some('a "quoted" purpose'),
				});
				yield* writeDeclaredConfig({ file, expected: text, next }).pipe(Effect.provide(GitLayer));
				const set = yield* setAt(dir);
				const entry = set.checkouts.find((checkout) => checkout.name === "shared");
				assert.isDefined(entry);
				assert.strictEqual(entry?.kind, "submodule");
				assert.strictEqual(entry?.access, "read");
				assert.deepStrictEqual(entry?.purpose, Option.some('a "quoted" purpose'));
				assert.deepStrictEqual(entry?.bundles, Option.some(["patterns"]));
			}),
		),
	);

	it.effect("the local file: created with only the table, and resolves as a local clone", () =>
		withDir("okfit-declare-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, { "okfit.toml": PROJECT });
				const file = join(dir, "okfit.local.toml");
				const next = ok("", { kind: "clone", path: "shared" });
				yield* writeDeclaredConfig({ file, expected: Option.none(), next }).pipe(Effect.provide(GitLayer));
				assert.strictEqual(
					yield* Effect.promise(() => readFile(file, "utf8")),
					'[checkouts.shared]\nrepo = "acme/shared"\npath = "shared"\nkind = "clone"\n',
				);
				const set = yield* setAt(dir);
				const entry = set.checkouts.find((checkout) => checkout.name === "shared");
				assert.strictEqual(entry?.declaredIn, "local");
				assert.strictEqual(entry?.kind, "clone");
			}),
		),
	);
});
