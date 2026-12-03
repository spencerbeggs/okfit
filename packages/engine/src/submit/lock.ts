import { AtomicFile } from "@effected/files";
import type { PlatformError } from "effect";
import { Clock, Context, Effect, FileSystem, Option, Path, Schema } from "effect";
import { InFlightRecordError } from "./inflight.js";

/**
 * Another run holds the checkout's lock: the lock file's path.
 *
 * @public
 */
export class CheckoutBusy extends Schema.TaggedError<CheckoutBusy>()("CheckoutBusy", { path: Schema.String }) {}

/**
 * The process facts the checkout lock needs and the engine may not read itself (it reads no `process`): this
 * process's id, and whether another one is running. The default records pid `0` and treats every pid as running, so a
 * lock is then taken over only when it is old; a front end that owns the process provides the real pair.
 *
 * @public
 */
export const CheckoutLockProcess = Context.Reference<{
	readonly pid: number;
	readonly isRunning: (pid: number) => boolean;
}>("okfit/CheckoutLockProcess", { defaultValue: () => ({ pid: 0, isRunning: () => true }) });

const LOCK = "okfit-settle.lock";
const STALE_AFTER_MILLIS = 15 * 60 * 1000;

const Held = Schema.fromJsonString(Schema.Struct({ pid: Schema.Number, at: Schema.Number }));

/**
 * Run `effect` while holding the checkout's lock, `okfit-settle.lock` inside `gitDir`. The lock is created
 * exclusively (never through a link), holds `{ pid, at }`, and is removed on success, failure and interruption. A lock
 * held by a process that is not running, or older than 15 minutes, is taken over; any other fails `CheckoutBusy`. A
 * lock path that is a symbolic link is refused.
 *
 * @public
 */
export const withCheckoutLock = <A, E, R>(
	gitDir: string,
	effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | CheckoutBusy | InFlightRecordError, R | FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const proc = yield* CheckoutLockProcess;
		const file = path.join(gitDir, LOCK);
		const refuse = (message: string) => new InFlightRecordError({ path: file, message });
		const io = <X, R2>(what: string, step: Effect.Effect<X, { readonly message: string }, R2>) =>
			step.pipe(Effect.mapError((cause) => refuse(`cannot ${what}: ${cause.message}`)));

		const create = Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			return yield* fs.writeFileString(file, JSON.stringify({ pid: proc.pid, at: now }), { flag: "wx", mode: 0o600 });
		});

		/** Whether the lock on disk may be taken over: its holder is gone, or it is old. A link is refused. */
		const takeable = Effect.gen(function* () {
			const info = yield* io("inspect the checkout lock", fs.stat(file).pipe(Effect.map(Option.some)));
			const now = yield* Clock.currentTimeMillis;
			const text = yield* fs.readFileString(file).pipe(Effect.option);
			const held = Option.flatMap(text, (value) => Schema.decodeUnknownOption(Held)(value));
			if (Option.isSome(held)) return now - held.value.at > STALE_AFTER_MILLIS || !proc.isRunning(held.value.pid);
			// Unreadable or not ours: the file's own age decides.
			const modified = Option.flatMap(info, (stat) => stat.mtime);
			return Option.isSome(modified) && now - modified.value.getTime() > STALE_AFTER_MILLIS;
		});

		const acquire = Effect.gen(function* () {
			const confinement = yield* io("confine the checkout lock", AtomicFile.checkConfined(file, { confineTo: gitDir }));
			if (confinement._tag === "Refused") {
				return yield* Effect.fail(refuse(`the checkout lock is refused (${confinement.reason})`));
			}
			const taken = (error: PlatformError.PlatformError) => error.reason._tag === "AlreadyExists";
			const created = yield* create.pipe(
				Effect.as(true),
				Effect.catchTag("PlatformError", (error) =>
					taken(error) ? Effect.succeed(false) : Effect.fail<CheckoutBusy | InFlightRecordError>(refuse(error.message)),
				),
			);
			if (created) return;
			if (!(yield* takeable)) return yield* new CheckoutBusy({ path: file });
			yield* io("remove the stale checkout lock", fs.remove(file, { force: true }));
			yield* create.pipe(
				Effect.catchTag("PlatformError", (error) =>
					Effect.fail<CheckoutBusy | InFlightRecordError>(
						taken(error) ? new CheckoutBusy({ path: file }) : refuse(error.message),
					),
				),
			);
		});

		return yield* Effect.acquireUseRelease(
			acquire,
			() => effect,
			() => fs.remove(file, { force: true }).pipe(Effect.ignore),
		);
	});
