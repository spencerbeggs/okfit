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

/** FNV-1a of a text, as hex: names the takeover guard of one stale lock. */
const fingerprint = (text: string): string => {
	let hash = 0x811c9dc5;
	for (let index = 0; index < text.length; index += 1) {
		hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193) >>> 0;
	}
	return hash.toString(16);
};
const STALE_AFTER_MILLIS = 15 * 60 * 1000;

const Held = Schema.fromJsonString(
	Schema.Struct({ pid: Schema.Number, at: Schema.Number, token: Schema.optionalKey(Schema.String) }),
);

/**
 * Run `effect` while holding the checkout's lock, `okfit-settle.lock` inside `gitDir`. The lock is created
 * exclusively (never through a link), holds `{ pid, at, token }`, and on release is removed only while it still
 * carries this run's token. A lock held by a process that is not running, or older than 15 minutes, is taken over: the
 * stale file is first renamed to a name only this run knows, so exactly one taker owns it, and is checked to be the
 * very file that was judged stale; any other fails `CheckoutBusy`. A lock path that is a symbolic link is refused.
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
		const busy = () => new CheckoutBusy({ path: file });
		const notFound = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";
		const taken = (error: PlatformError.PlatformError) => error.reason._tag === "AlreadyExists";
		const unexpected = (what: string) => (error: PlatformError.PlatformError) =>
			Effect.fail<InFlightRecordError>(refuse(`cannot ${what}: ${error.message}`));

		const token = yield* Effect.sync(() => crypto.randomUUID());

		/**
		 * Create the lock exclusively; `false` when one exists. A file this run created but could not fill is removed; a
		 * failure to open it created nothing, so nothing is removed.
		 */
		const create = Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const body = new TextEncoder().encode(JSON.stringify({ pid: proc.pid, at: now, token }));
			const opened = yield* fs.open(file, { flag: "wx", mode: 0o600 }).pipe(
				Effect.map(Option.some),
				Effect.catchTag("PlatformError", (error) =>
					taken(error) ? Effect.succeed(Option.none<FileSystem.File>()) : unexpected("create the checkout lock")(error),
				),
			);
			if (Option.isNone(opened)) return false;
			yield* opened.value
				.writeAll(body)
				.pipe(
					Effect.catchTag("PlatformError", (error) =>
						fs
							.remove(file, { force: true })
							.pipe(Effect.ignore, Effect.andThen(unexpected("write the checkout lock")(error))),
					),
				);
			return true;
		}).pipe(Effect.scoped);

		type Verdict =
			| { readonly _tag: "Gone" }
			| { readonly _tag: "Live" }
			| { readonly _tag: "Stale"; readonly raw: string };

		/** What the lock on disk is: gone, held, or stale (with the exact text that was judged). */
		const inspect: Effect.Effect<Verdict, InFlightRecordError> = Effect.gen(function* () {
			const text = yield* fs.readFileString(file).pipe(
				Effect.map(Option.some),
				Effect.catchTag("PlatformError", (error) =>
					notFound(error) ? Effect.succeed(Option.none<string>()) : unexpected("read the checkout lock")(error),
				),
			);
			if (Option.isNone(text)) return { _tag: "Gone" } as const;
			const now = yield* Clock.currentTimeMillis;
			const held = Schema.decodeUnknownOption(Held)(text.value);
			if (Option.isSome(held)) {
				const stale = now - held.value.at > STALE_AFTER_MILLIS || !proc.isRunning(held.value.pid);
				return stale ? ({ _tag: "Stale", raw: text.value } as const) : ({ _tag: "Live" } as const);
			}
			// Unreadable or not ours: the file's own age decides.
			const info = yield* fs.stat(file).pipe(
				Effect.map(Option.some),
				Effect.catchTag("PlatformError", (error) =>
					notFound(error)
						? Effect.succeed(Option.none<FileSystem.File.Info>())
						: unexpected("inspect the checkout lock")(error),
				),
			);
			if (Option.isNone(info)) return { _tag: "Gone" } as const;
			const modified = info.value.mtime;
			return Option.isSome(modified) && now - modified.value.getTime() > STALE_AFTER_MILLIS
				? ({ _tag: "Stale", raw: text.value } as const)
				: ({ _tag: "Live" } as const);
		});

		/**
		 * Take over the stale lock whose text is `raw`, and create this run's lock in its place. Takers of one stale lock
		 * are serialised by an exclusive guard file named for that text, so only one of them ever touches it and a rival
		 * that judged the same lock finds the guard held (busy). The winner re-reads the lock under the guard: a lock that
		 * no longer reads `raw` was replaced, and nothing is removed. The stale file is moved to a name only this run knows
		 * and checked once more before it is deleted, so a lock created in the instant after the last check is put back
		 * exclusively, never deleted. `true` when this run now holds the lock.
		 */
		const takeOver = (raw: string) =>
			Effect.gen(function* () {
				const guard = `${file}.takeover-${fingerprint(raw)}`;
				const claimed = `${file}.${token}.stale`;
				const guarded = yield* fs.writeFileString(guard, token, { flag: "wx", mode: 0o600 }).pipe(
					Effect.as(true),
					Effect.catchTag("PlatformError", (error) =>
						taken(error) ? Effect.succeed(false) : unexpected("guard the checkout lock takeover")(error),
					),
				);
				if (!guarded) {
					// A taker that died holding the guard must not block the lock for good: an old guard is cleared.
					const info = yield* fs.stat(guard).pipe(Effect.option);
					const now = yield* Clock.currentTimeMillis;
					const old = Option.exists(info, (i) => Option.exists(i.mtime, (m) => now - m.getTime() > STALE_AFTER_MILLIS));
					if (old) yield* fs.remove(guard, { force: true }).pipe(Effect.ignore);
					return yield* Effect.fail(busy());
				}
				return yield* Effect.gen(function* () {
					const now = yield* inspect;
					if (now._tag !== "Stale" || now.raw !== raw) return false;
					const claim = Effect.gen(function* () {
						const moved = yield* fs.rename(file, claimed).pipe(
							Effect.as(true),
							Effect.catchTag("PlatformError", (error) =>
								notFound(error) ? Effect.succeed(false) : unexpected("claim the stale checkout lock")(error),
							),
						);
						if (!moved) return false;
						const seen = yield* fs
							.readFileString(claimed)
							.pipe(
								Effect.catchTag("PlatformError", (error) =>
									fs
										.link(claimed, file)
										.pipe(Effect.ignore, Effect.andThen(unexpected("read the claimed checkout lock")(error))),
								),
							);
						const verified = seen === raw;
						if (!verified) yield* fs.link(claimed, file).pipe(Effect.ignore);
						yield* fs.remove(claimed, { force: true }).pipe(Effect.ignore);
						return verified;
					}).pipe(Effect.uninterruptible);
					const claimedStale = yield* claim;
					return claimedStale && (yield* create);
				}).pipe(Effect.ensuring(fs.remove(guard, { force: true }).pipe(Effect.ignore)));
			});

		const acquire = Effect.gen(function* () {
			const confinement = yield* AtomicFile.checkConfined(file, { confineTo: gitDir }).pipe(
				Effect.catchTag("PlatformError", unexpected("confine the checkout lock")),
			);
			if (confinement._tag === "Refused") {
				return yield* Effect.fail(refuse(`the checkout lock is refused (${confinement.reason})`));
			}
			// A holder that releases between a failed create and the inspection makes the next attempt succeed, so one
			// retry is allowed for it; a second miss means a rival is active.
			for (let attempt = 0; attempt < 2; attempt += 1) {
				if (yield* create) return;
				const verdict = yield* inspect;
				if (verdict._tag === "Live") return yield* Effect.fail(busy());
				if (verdict._tag === "Stale" && (yield* takeOver(verdict.raw))) return;
			}
			return yield* Effect.fail(busy());
		});

		const release = Effect.gen(function* () {
			const text = yield* fs.readFileString(file).pipe(
				Effect.map(Option.some),
				Effect.catchTag("PlatformError", (error) =>
					notFound(error) ? Effect.succeed(Option.none<string>()) : Effect.fail(error),
				),
			);
			const mine = Option.exists(text, (value) =>
				Option.exists(Schema.decodeUnknownOption(Held)(value), (held) => held.token === token),
			);
			if (mine) yield* fs.remove(file, { force: true });
		}).pipe(Effect.catch(() => Effect.logWarning(`${LOCK} could not be released`)));

		return yield* Effect.acquireUseRelease(
			acquire,
			() => effect,
			() => release,
		);
	});
