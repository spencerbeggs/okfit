// `declareCheckout`: the whole read, compute, write under a lock file beside the config, over real temp directories.

import { chmodSync, existsSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import type { CheckoutDeclaration } from "@okfit/engine";
import {
	CheckoutConfigChangedError,
	CheckoutConfigIoError,
	CheckoutConfigLockedError,
	DeclareCheckoutError,
	declareCheckout,
} from "@okfit/engine";
import { Deferred, Duration, Effect, Fiber, FileSystem, Option } from "effect";
import { withDir } from "../utils/git.js";
import { GitAndPlatform } from "../utils/mountRun.js";

const declaration = (name: string, over: Partial<CheckoutDeclaration> = {}): CheckoutDeclaration => ({
	name,
	repo: `acme/${name}`,
	url: Option.none(),
	path: `bundles/${name}`,
	kind: "clone",
	branch: Option.none(),
	bundles: Option.none(),
	access: Option.none(),
	purpose: Option.none(),
	...over,
});

const PROJECT = '[bundle]\npath = "okf"\nprofile = "none"\n';
const FAST = { attempts: 3, interval: Duration.millis(20) } as const;
const readdirSyncSorted = (dir: string) => readdirSync(dir).sort();
const lockOf = (file: string) => `${file}.okfit-lock`;

const provided = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | import("effect").Path.Path>) =>
	effect.pipe(Effect.provide(GitAndPlatform));

describe("declareCheckout: the lock", () => {
	it.live("two fibers racing on one file: never a silent loss", () =>
		withDir("okfit-lock-", (dir) =>
			Effect.gen(function* () {
				for (let round = 0; round < 8; round++) {
					const file = join(dir, `okfit-${String(round)}.toml`);
					yield* Effect.promise(() => writeFile(file, PROJECT));
					const results = yield* provided(
						Effect.all(
							[
								Effect.result(declareCheckout({ file, declaration: declaration("ca") })),
								Effect.result(declareCheckout({ file, declaration: declaration("cb") })),
							],
							{ concurrency: 2 },
						),
					);
					const text = readFileSync(file, "utf8");
					const present = ["ca", "cb"].filter((name) => text.includes(`[checkouts.${name}]`));
					const succeeded = results.map((result, index) =>
						result._tag === "Success" ? ["ca", "cb"][index] : undefined,
					);
					// every success has its table; a failure is the lock error and has none
					for (const [index, result] of results.entries()) {
						const name = ["ca", "cb"][index] as string;
						if (result._tag === "Success")
							assert.include(present, name, `round ${String(round)}: ${name} reported success but is missing`);
						else {
							assert.instanceOf(result.failure, CheckoutConfigLockedError);
							assert.notInclude(present, name);
						}
					}
					assert.isAbove(present.length, 0);
					assert.strictEqual(present.length, succeeded.filter((name) => name !== undefined).length);
					assert.isFalse(existsSync(lockOf(file)), "the lock is released");
				}
			}),
		),
	);

	it.live("a leftover lock: the edit retries, then fails with the hint and touches nothing", () =>
		withDir("okfit-lock-", (dir) =>
			Effect.gen(function* () {
				const file = join(dir, "okfit.toml");
				yield* Effect.promise(() => writeFile(file, PROJECT));
				writeFileSync(lockOf(file), "pid 1\n");
				const error = yield* Effect.flip(
					provided(declareCheckout({ file, declaration: declaration("ca"), lock: FAST })),
				);
				assert.instanceOf(error, CheckoutConfigLockedError);
				assert.include(error.message, "another okfit process is editing");
				assert.include(error.message, lockOf(file));
				assert.include(error.message, "delete the lock file");
				assert.strictEqual(readFileSync(file, "utf8"), PROJECT);
				assert.strictEqual(readFileSync(lockOf(file), "utf8"), "pid 1\n", "somebody else's lock is not removed");
			}),
		),
	);

	it.live("the lock holds its owner and a timestamp while held, and is gone after success and after a refusal", () =>
		withDir("okfit-lock-", (dir) =>
			Effect.gen(function* () {
				const file = join(dir, "okfit.toml");
				yield* Effect.promise(() => writeFile(file, PROJECT));
				const base = yield* FileSystem.FileSystem;
				let seen = "";
				const spy = new Proxy(base, {
					get: (target, key, receiver) => {
						const value = Reflect.get(target, key, receiver);
						if (key !== "readFile" || typeof value !== "function") return value;
						return (...args: Array<unknown>) => {
							if (existsSync(lockOf(file))) seen = readFileSync(lockOf(file), "utf8");
							return (value as (...a: Array<unknown>) => Effect.Effect<unknown>).apply(target, args);
						};
					},
				});
				yield* declareCheckout({ file, declaration: declaration("ca"), lock: { owner: "4242" } }).pipe(
					Effect.provideService(FileSystem.FileSystem, spy),
					Effect.provide(GitAndPlatform),
				);
				assert.match(seen, /^4242 \d{4}-\d{2}-\d{2}T[\d:.]+Z\n$/);
				assert.isFalse(existsSync(lockOf(file)));
				// a refusal (the name is taken) also releases it
				const taken = yield* Effect.flip(provided(declareCheckout({ file, declaration: declaration("ca") })));
				assert.instanceOf(taken, DeclareCheckoutError);
				assert.isFalse(existsSync(lockOf(file)));
			}).pipe(Effect.provide(GitAndPlatform)),
		),
	);

	it.live("an interrupted edit leaves no lock behind and no table", () =>
		withDir("okfit-lock-", (dir) =>
			Effect.gen(function* () {
				const file = join(dir, "okfit.toml");
				yield* Effect.promise(() => writeFile(file, PROJECT));
				const base = yield* FileSystem.FileSystem;
				const holding = yield* Deferred.make<void>();
				const spy = new Proxy(base, {
					get: (target, key, receiver) => {
						const value = Reflect.get(target, key, receiver);
						if (key !== "readFile" || typeof value !== "function") return value;
						// The lock is held by the time the config is read: stop here until interrupted.
						return (..._args: Array<unknown>) =>
							Effect.flatMap(Deferred.succeed(holding, undefined), () => Effect.never);
					},
				});
				const fiber = yield* Effect.forkChild(
					declareCheckout({ file, declaration: declaration("ca") }).pipe(
						Effect.provideService(FileSystem.FileSystem, spy),
						Effect.provide(GitAndPlatform),
					),
				);
				yield* Deferred.await(holding);
				assert.isTrue(existsSync(lockOf(file)), "held while working");
				yield* Fiber.interrupt(fiber);
				assert.isFalse(existsSync(lockOf(file)), "the lock is released on interruption");
				assert.strictEqual(readFileSync(file, "utf8"), PROJECT);
			}).pipe(Effect.provide(GitAndPlatform)),
		),
	);
});

describe("declareCheckout: the write is confirmed", () => {
	it.live("a config replaced by someone else right after the write is reported, not passed over", () =>
		withDir("okfit-lock-", (dir) =>
			Effect.gen(function* () {
				const file = join(dir, "okfit.toml");
				yield* Effect.promise(() => writeFile(file, PROJECT));
				const base = yield* FileSystem.FileSystem;
				const spy = new Proxy(base, {
					get: (target, key, receiver) => {
						const value = Reflect.get(target, key, receiver);
						if (key !== "rename" || typeof value !== "function") return value;
						// Right after our own rename another editor replaces the file.
						return (...args: Array<unknown>) =>
							Effect.tap((value as (...a: Array<unknown>) => Effect.Effect<unknown>).apply(target, args), () =>
								Effect.sync(() => writeFileSync(file, `${PROJECT}# theirs\n`)),
							);
					},
				});
				const error = yield* Effect.flip(
					declareCheckout({ file, declaration: declaration("ca") }).pipe(
						Effect.provideService(FileSystem.FileSystem, spy),
						Effect.provide(GitAndPlatform),
					),
				);
				assert.instanceOf(error, CheckoutConfigChangedError);
				assert.include(error.message, "changed");
				assert.isFalse(existsSync(lockOf(file)));
			}).pipe(Effect.provide(GitAndPlatform)),
		),
	);
});

describe("declareCheckout: what goes wrong is said in words", () => {
	const messageOf = (error: unknown): string => (error as { readonly message: string }).message;
	const clean = (text: string, dir: string) => {
		assert.notInclude(text, "PlatformError");
		assert.notInclude(text, ".effected-");
		assert.notInclude(text, ".tmp");
		assert.notInclude(text, "FileSystem.");
		assert.notInclude(text, "AtomicFile");
		assert.notInclude(text, "\n");
		void dir;
	};

	it.live("a read-only config file: CheckoutConfigIoError, cannot write, no raw platform text", () =>
		withDir("okfit-io-", (dir) =>
			Effect.gen(function* () {
				const file = join(dir, "okfit.toml");
				yield* Effect.promise(() => writeFile(file, PROJECT));
				chmodSync(file, 0o444);
				const error = yield* Effect.flip(provided(declareCheckout({ file, declaration: declaration("ca") })));
				assert.instanceOf(error, CheckoutConfigIoError);
				assert.include(messageOf(error), `cannot write ${file}`);
				assert.include(messageOf(error), "permission denied");
				clean(messageOf(error), dir);
				assert.strictEqual(readFileSync(file, "utf8"), PROJECT);
				assert.isFalse(existsSync(lockOf(file)));
				chmodSync(file, 0o644);
			}),
		),
	);

	it.live("an unwritable directory: cannot write, nothing left behind", () =>
		withDir("okfit-io-", (dir) =>
			Effect.gen(function* () {
				yield* Effect.promise(() => mkdir(join(dir, "ro")));
				const file = join(dir, "ro", "okfit.toml");
				writeFileSync(file, PROJECT);
				chmodSync(join(dir, "ro"), 0o555);
				const error = yield* Effect.flip(provided(declareCheckout({ file, declaration: declaration("ca") })));
				chmodSync(join(dir, "ro"), 0o755);
				assert.instanceOf(error, CheckoutConfigIoError);
				assert.include(messageOf(error), "cannot write");
				clean(messageOf(error), dir);
				assert.deepStrictEqual(readdirSyncSorted(join(dir, "ro")), ["okfit.toml"]);
			}),
		),
	);

	it.live("an unreadable config file: cannot read", () =>
		withDir("okfit-io-", (dir) =>
			Effect.gen(function* () {
				const file = join(dir, "okfit.toml");
				writeFileSync(file, PROJECT);
				chmodSync(file, 0o000);
				const error = yield* Effect.flip(provided(declareCheckout({ file, declaration: declaration("ca") })));
				chmodSync(file, 0o644);
				assert.instanceOf(error, CheckoutConfigIoError);
				assert.include(messageOf(error), `cannot read ${file}`);
				clean(messageOf(error), dir);
			}),
		),
	);

	it.live("a directory where the config should be: cannot read, in words", () =>
		withDir("okfit-io-", (dir) =>
			Effect.gen(function* () {
				const file = join(dir, "okfit.toml");
				yield* Effect.promise(() => mkdir(file));
				const error = yield* Effect.flip(provided(declareCheckout({ file, declaration: declaration("ca") })));
				assert.instanceOf(error, CheckoutConfigIoError);
				assert.include(messageOf(error), `cannot read ${file}`);
				clean(messageOf(error), dir);
			}),
		),
	);

	it.live(
		"a config file that is a symbolic link: refused (config-link) with the pointer to the real file, nothing written",
		() =>
			withDir("okfit-io-", (dir) =>
				Effect.gen(function* () {
					yield* Effect.promise(async () => {
						await mkdir(join(dir, "elsewhere"));
						await mkdir(join(dir, "project"));
						await writeFile(join(dir, "elsewhere", "real.toml"), PROJECT);
						await symlink(join(dir, "elsewhere", "real.toml"), join(dir, "project", "okfit.toml"));
					});
					const file = join(dir, "project", "okfit.toml");
					const error = yield* Effect.flip(provided(declareCheckout({ file, declaration: declaration("ca") })));
					assert.instanceOf(error, DeclareCheckoutError);
					if (error instanceof DeclareCheckoutError) assert.strictEqual(error.code, "config-link");
					assert.include(
						messageOf(error),
						`${file} is a symbolic link; okfit does not write through links: edit the file it points to, or pass --config <that file>`,
					);
					clean(messageOf(error), dir);
					assert.strictEqual(readFileSync(join(dir, "elsewhere", "real.toml"), "utf8"), PROJECT);
					assert.isFalse(existsSync(lockOf(file)));
				}),
			),
	);
});

describe("declareCheckout: a link the consumer holds above the config is followed", () => {
	it.live("the table lands in the real file behind a symlinked directory and nothing else changes", () =>
		withDir("okfit-link-", (dir) =>
			Effect.gen(function* () {
				yield* Effect.promise(async () => {
					await mkdir(join(dir, "real"));
					await writeFile(join(dir, "real", "okfit.toml"), PROJECT);
					await writeFile(join(dir, "real", "other.txt"), "x");
				});
				symlinkSync(join(dir, "real"), join(dir, "linked"));
				yield* provided(declareCheckout({ file: join(dir, "linked", "okfit.toml"), declaration: declaration("ca") }));
				const text = readFileSync(join(dir, "real", "okfit.toml"), "utf8");
				assert.isTrue(text.startsWith(PROJECT));
				assert.include(text, "[checkouts.ca]");
				assert.deepStrictEqual(readdirSyncSorted(join(dir, "real")), ["okfit.toml", "other.txt"]);
				assert.strictEqual(readFileSync(join(dir, "real", "other.txt"), "utf8"), "x");
				assert.isTrue(existsSync(join(dir, "linked")));
			}),
		),
	);
});
