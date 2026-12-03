import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import type { FileSystem, Path } from "effect";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { CheckoutLockProcess, withCheckoutLock } from "../../src/submit/index.js";
import { withDir } from "../utils/git.js";

const LOCK = "okfit-settle.lock";
const exists = (file: string) =>
	Effect.promise(() =>
		stat(file).then(
			() => true,
			() => false,
		),
	);
const provide = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
	effect.pipe(Effect.provide(NodeServices.layer));
const running = (alive: boolean, pid = 4242) =>
	Effect.provideService(CheckoutLockProcess, { pid, isRunning: () => alive });
const tagOf = (error: unknown) => (error as { _tag: string })._tag;

describe("withCheckoutLock", () => {
	it.effect("holds the lock inside the effect and removes it after success", () =>
		withDir("okfit-lock-", (dir) =>
			provide(
				Effect.gen(function* () {
					const inside = yield* withCheckoutLock(
						dir,
						Effect.promise(
							async () => JSON.parse(await readFile(join(dir, LOCK), "utf8")) as { pid: number; at: number },
						),
					).pipe(running(true, 77));
					assert.strictEqual(inside.pid, 77);
					assert.strictEqual(typeof inside.at, "number");
					assert.isFalse(yield* exists(join(dir, LOCK)));
				}),
			),
		),
	);

	it.effect("removes the lock after a failure", () =>
		withDir("okfit-lock-", (dir) =>
			provide(
				Effect.gen(function* () {
					const error = yield* withCheckoutLock(dir, Effect.fail("boom")).pipe(Effect.flip);
					assert.strictEqual(error, "boom");
					assert.isFalse(yield* exists(join(dir, LOCK)));
				}),
			),
		),
	);

	it.live("removes the lock after interruption", () =>
		withDir("okfit-lock-", (dir) =>
			provide(
				Effect.gen(function* () {
					const fiber = yield* Effect.forkChild(withCheckoutLock(dir, Effect.never));
					for (let i = 0; i < 200 && !(yield* exists(join(dir, LOCK))); i += 1) yield* Effect.sleep("5 millis");
					assert.isTrue(yield* exists(join(dir, LOCK)));
					yield* Fiber.interrupt(fiber);
					assert.isFalse(yield* exists(join(dir, LOCK)));
				}),
			),
		),
	);

	it.effect("a second holder fails CheckoutBusy and leaves the first lock in place", () =>
		withDir("okfit-lock-", (dir) =>
			provide(
				Effect.gen(function* () {
					const error = yield* withCheckoutLock(
						dir,
						Effect.gen(function* () {
							const second = yield* withCheckoutLock(dir, Effect.void).pipe(Effect.flip);
							assert.isTrue(yield* exists(join(dir, LOCK)));
							return second;
						}),
					).pipe(running(true));
					assert.strictEqual(tagOf(error), "CheckoutBusy");
					assert.isFalse(yield* exists(join(dir, LOCK)));
				}),
			),
		),
	);

	it.effect("takes over a lock whose process is not running", () =>
		withDir("okfit-lock-", (dir) =>
			provide(
				Effect.gen(function* () {
					yield* TestClock.setTime(1_000_000);
					yield* Effect.promise(() => writeFile(join(dir, LOCK), JSON.stringify({ pid: 999, at: 1_000_000 })));
					assert.strictEqual(yield* withCheckoutLock(dir, Effect.succeed("ran")).pipe(running(false)), "ran");
				}),
			),
		),
	);

	it.effect("takes over a lock older than 15 minutes, and refuses a younger one of a running process", () =>
		withDir("okfit-lock-", (dir) =>
			provide(
				Effect.gen(function* () {
					yield* TestClock.setTime(20 * 60 * 1000);
					const write = (at: number) =>
						Effect.promise(() => writeFile(join(dir, LOCK), JSON.stringify({ pid: 999, at })));
					yield* write(10 * 60 * 1000);
					const busy = yield* withCheckoutLock(dir, Effect.void).pipe(running(true), Effect.flip);
					assert.strictEqual(tagOf(busy), "CheckoutBusy");
					yield* write(4 * 60 * 1000);
					assert.strictEqual(yield* withCheckoutLock(dir, Effect.succeed("ran")).pipe(running(true)), "ran");
				}),
			),
		),
	);

	it.effect("refuses a lock file that is a symbolic link, and never writes through it", () =>
		withDir("okfit-lock-", (dir) =>
			provide(
				Effect.gen(function* () {
					const gitDir = join(dir, "git");
					const outside = join(dir, "outside");
					yield* Effect.promise(async () => {
						await mkdir(gitDir);
						await writeFile(outside, "keep");
						await symlink(outside, join(gitDir, LOCK));
					});
					const error = yield* withCheckoutLock(gitDir, Effect.void).pipe(Effect.flip);
					assert.strictEqual(tagOf(error), "InFlightRecordError");
					assert.strictEqual(yield* Effect.promise(() => readFile(outside, "utf8")), "keep");
				}),
			),
		),
	);
});
