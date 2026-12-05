import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "@effect/vitest";
import { LspUri } from "@effected/lsp";
import { Deferred, Effect, Fiber, Option, Ref } from "effect";
import { TestClock } from "effect/testing";
import { URI_OPTIONS } from "../../src/convert/platform.js";
import { makeDiagnosticsFeature, makeRevalidatePublisher } from "../../src/features/diagnostics.js";
import { makeDocumentMemory } from "../../src/session/documents.js";
import type { SessionHandle } from "../../src/session/registry.js";
import { makeSessionRegistry } from "../../src/session/registry.js";
import type { RecordedNotification } from "../utils/fakeTransport.js";
import { makeBlockingTransport, makeRecordingTransport } from "../utils/fakeTransport.js";
import { copyFixtureProject } from "../utils/fixture.js";
import type { Published } from "../utils/harness.js";
import { notify } from "../utils/harness.js";
import { testPlatform } from "../utils/platform.js";
import { makeSetHarness } from "../utils/setHarness.js";

/**
 * Config-reload and dropped-session cleanup, task 4 of the phase 4 plan
 * (phase 4 added config reload). These tests wire
 * `makeSessionRegistry` + `makeRevalidatePublisher` + `makeDiagnosticsFeature`
 * directly, the same three constructors `server.ts` composes, against a fake
 * transport that only records `sendNotification` calls -- no JSON-RPC round
 * trip, so `it.effect`'s virtual clock governs every debounce with
 * `TestClock.adjust`, unlike `server.test.ts`'s `it.live` harness.
 */

const platform = testPlatform();

/** The "old" config for test (a) and (b): status_missing "warn" instead of the base fixture's "off". */
const OLD_CONFIG_VARIANT_PATH = fileURLToPath(new URL("../fixtures/config-variant.okfit.toml", import.meta.url));
/** Malformed TOML, same as `registry.test.ts`'s: never builds a session. */
const BROKEN_CONFIG = "[lint\nbroken = ";
/** Replaces alpha.md's one link with a dangling one; used against any file whose disk text contains that line. */
const BROKEN_LINK = (text: string) => text.replace("See [Beta](beta.md).", "See [Nowhere](nowhere.md).");

interface RecordedPublish {
	readonly uri: string;
	readonly diagnostics: ReadonlyArray<{ readonly code?: string | number }>;
}

/** Every `textDocument/publishDiagnostics` call recorded so far, in order. */
const published = (notifications: ReadonlyArray<RecordedNotification>): ReadonlyArray<RecordedPublish> =>
	notifications
		.filter((notification) => notification.method === "textDocument/publishDiagnostics")
		.map((notification) => notification.params as RecordedPublish);

/**
 * A fresh fixture copy wired with a real registry, publisher and diagnostics
 * feature. The workspace folders are `root` alone unless `foldersOf` names
 * others; `disposed` records the bundle root of every `onDispose` call.
 */
const setup = (foldersOf: (root: string) => ReadonlyArray<string> = (root) => [root]) =>
	Effect.gen(function* () {
		const { root } = yield* copyFixtureProject({ okfVersion: "0.3" });
		const { transport, notifications } = makeRecordingTransport();
		const publisher = yield* makeRevalidatePublisher(transport, yield* makeDocumentMemory());
		const disposed: Array<string> = [];
		const adoptBox: { adopt: ((handle: SessionHandle) => Effect.Effect<void>) | undefined } = { adopt: undefined };
		const registry = yield* makeSessionRegistry({
			delay: "10 millis",
			maxWait: "10 seconds",
			onRevalidate: publisher.publish,
			onRebuilt: (handle) => Effect.suspend(() => adoptBox.adopt?.(handle) ?? Effect.void),
			onDispose: (handle) =>
				Effect.andThen(
					Effect.sync(() => void disposed.push(handle.bundleRoot)),
					publisher.clear(handle.bundleRoot),
				),
		});
		const feature = yield* makeDiagnosticsFeature(registry);
		adoptBox.adopt = feature.adopt;
		yield* registry.setFolders(foldersOf(root));
		return {
			root,
			registry,
			feature,
			notifications,
			disposed,
			alphaPath: join(root, "okf", "modules", "alpha.md"),
			betaPath: join(root, "okf", "modules", "beta.md"),
			configPath: join(root, ".okfit.toml"),
		};
	});

describe("config reload and dropped-session cleanup", () => {
	it.effect(
		"(a) a config change clears a diagnostic the new config drops, exactly once; a file whose diagnostics never appear is never published",
		() =>
			Effect.gen(function* () {
				const { root, registry, feature, notifications, alphaPath, betaPath, configPath } = yield* setup();
				const baseConfig = yield* Effect.promise(() => readFile(configPath, "utf8"));
				const oldConfig = yield* Effect.promise(() => readFile(OLD_CONFIG_VARIANT_PATH, "utf8"));
				yield* Effect.promise(() => writeFile(configPath, oldConfig, "utf8"));

				const alphaUri = LspUri.fromPath(alphaPath, URI_OPTIONS);
				const betaUri = LspUri.fromPath(betaPath, URI_OPTIONS);
				const gammaPath = join(root, "okf", "modules", "gamma.md");
				const gammaUri = LspUri.fromPath(gammaPath, URI_OPTIONS);
				// gamma.md exists only in the overlay, with an explicit status, so status_missing never
				// flags it under either config: it is the "never touched" control.
				const gammaText =
					"---\ntype: Module\ntitle: Gamma\ndescription: A control concept that never has a diagnostic.\nresource: gamma.md\nx-okfit-kind: package\nstatus: stable\n---\n\n# Gamma\n";

				yield* feature.onDocumentEvent({
					kind: "open",
					path: alphaPath,
					text: yield* Effect.promise(() => readFile(alphaPath, "utf8")),
					version: 1,
				});
				yield* feature.onDocumentEvent({
					kind: "open",
					path: betaPath,
					text: yield* Effect.promise(() => readFile(betaPath, "utf8")),
					version: 1,
				});
				yield* feature.onDocumentEvent({ kind: "open", path: gammaPath, text: gammaText, version: 1 });
				let handle = Option.getOrThrow(yield* registry.sessionFor(alphaPath));
				yield* TestClock.adjust("20 millis");
				yield* handle.scheduler.settle;

				const initial = published(notifications);
				assert.isTrue(
					initial.some((p) => p.uri === alphaUri && p.diagnostics.some((d) => d.code === "status-missing")),
				);
				assert.isTrue(initial.some((p) => p.uri === betaUri && p.diagnostics.some((d) => d.code === "status-missing")));
				assert.isFalse(initial.some((p) => p.uri === gammaUri));

				notifications.length = 0;
				yield* Effect.promise(() => writeFile(configPath, baseConfig, "utf8"));
				yield* feature.onWatchedFiles([configPath]);
				handle = Option.getOrThrow(yield* registry.sessionFor(alphaPath));
				yield* TestClock.adjust("20 millis");
				yield* handle.scheduler.settle;

				const afterSwap = published(notifications);
				assert.deepStrictEqual(
					afterSwap.filter((p) => p.uri === alphaUri),
					[{ uri: alphaUri, diagnostics: [] }],
				);
				assert.deepStrictEqual(
					afterSwap.filter((p) => p.uri === betaUri),
					[{ uri: betaUri, diagnostics: [] }],
				);
				// gamma is unaffected by the config swap: still never published, over the whole test.
				assert.isFalse(published(notifications).some((p) => p.uri === gammaUri));
			}).pipe(Effect.scoped, Effect.provide(platform)),
	);

	it.effect(
		"(b) an open document with unsaved text is validated from its overlay after a config-change rebuild, not from disk",
		() =>
			Effect.gen(function* () {
				const { registry, feature, notifications, alphaPath, configPath } = yield* setup();
				const baseConfig = yield* Effect.promise(() => readFile(configPath, "utf8"));
				const alphaOnDisk = yield* Effect.promise(() => readFile(alphaPath, "utf8"));
				const brokenOverlay = BROKEN_LINK(alphaOnDisk);
				const alphaUri = LspUri.fromPath(alphaPath, URI_OPTIONS);

				yield* feature.onDocumentEvent({ kind: "open", path: alphaPath, text: brokenOverlay, version: 1 });
				let handle = Option.getOrThrow(yield* registry.sessionFor(alphaPath));
				yield* TestClock.adjust("20 millis");
				yield* handle.scheduler.settle;
				assert.isTrue(
					published(notifications).some(
						(p) => p.uri === alphaUri && p.diagnostics.some((d) => d.code === "broken-links"),
					),
				);

				notifications.length = 0;
				// Re-saving the same config content is still a config-file event (the watcher matches by
				// basename, not by content), so this exercises the rebuild path without also changing what
				// alpha.md's diagnostics *should* be -- isolating the overlay-carry behaviour this test targets.
				yield* Effect.promise(() => writeFile(configPath, baseConfig, "utf8"));
				yield* feature.onWatchedFiles([configPath]);
				handle = Option.getOrThrow(yield* registry.sessionFor(alphaPath));
				yield* TestClock.adjust("20 millis");
				yield* handle.scheduler.settle;

				// Disk still has the clean, un-broken alpha.md: had the overlay not carried over, the rebuilt
				// session would validate that and publish nothing further for it.
				assert.isTrue(
					published(notifications).some(
						(p) => p.uri === alphaUri && p.diagnostics.some((d) => d.code === "broken-links"),
					),
				);
			}).pipe(Effect.scoped, Effect.provide(platform)),
	);

	it.effect(
		"(c) removing a workspace folder clears every URI it had published non-empty, once; a URI already cleared gets no second []",
		() =>
			Effect.gen(function* () {
				const { root, registry, feature, notifications, alphaPath, betaPath } = yield* setup();
				const alphaBroken = BROKEN_LINK(yield* Effect.promise(() => readFile(alphaPath, "utf8")));
				const betaOnDisk = yield* Effect.promise(() => readFile(betaPath, "utf8"));
				const betaBroken = `${betaOnDisk}\nSee [Nowhere](nowhere.md).\n`;
				const alphaUri = LspUri.fromPath(alphaPath, URI_OPTIONS);
				const betaUri = LspUri.fromPath(betaPath, URI_OPTIONS);

				yield* feature.onDocumentEvent({ kind: "open", path: alphaPath, text: alphaBroken, version: 1 });
				yield* feature.onDocumentEvent({ kind: "open", path: betaPath, text: betaBroken, version: 1 });
				let handle = Option.getOrThrow(yield* registry.sessionFor(alphaPath));
				yield* TestClock.adjust("20 millis");
				yield* handle.scheduler.settle;
				assert.isTrue(published(notifications).some((p) => p.uri === alphaUri && p.diagnostics.length > 0));
				assert.isTrue(published(notifications).some((p) => p.uri === betaUri && p.diagnostics.length > 0));

				notifications.length = 0;
				// Fix beta only: its own next revalidate publishes [] and forgets it -- an ordinary publish,
				// not a dispose. This is the "already cleared" URI the removal below must not touch again.
				yield* feature.onDocumentEvent({ kind: "change", path: betaPath, text: betaOnDisk, version: 2 });
				handle = Option.getOrThrow(yield* registry.sessionFor(betaPath));
				yield* TestClock.adjust("20 millis");
				yield* handle.scheduler.settle;
				assert.deepStrictEqual(
					published(notifications).filter((p) => p.uri === betaUri),
					[{ uri: betaUri, diagnostics: [] }],
				);

				notifications.length = 0;
				yield* registry.removeFolders([root]);
				// Only alpha, still remembered non-empty, is cleared by the removal.
				assert.deepStrictEqual(published(notifications), [{ uri: alphaUri, diagnostics: [] }]);
			}).pipe(Effect.scoped, Effect.provide(platform)),
	);

	it.effect(
		"(d) rebuilding into a config that fails to load clears diagnostics; the next didOpen retries and republishes",
		() =>
			Effect.gen(function* () {
				const { registry, feature, notifications, alphaPath, configPath } = yield* setup();
				const goodConfig = yield* Effect.promise(() => readFile(configPath, "utf8"));
				const alphaBroken = BROKEN_LINK(yield* Effect.promise(() => readFile(alphaPath, "utf8")));
				const alphaUri = LspUri.fromPath(alphaPath, URI_OPTIONS);

				yield* feature.onDocumentEvent({ kind: "open", path: alphaPath, text: alphaBroken, version: 1 });
				let handle = Option.getOrThrow(yield* registry.sessionFor(alphaPath));
				yield* TestClock.adjust("20 millis");
				yield* handle.scheduler.settle;
				assert.isTrue(published(notifications).some((p) => p.uri === alphaUri && p.diagnostics.length > 0));

				notifications.length = 0;
				yield* Effect.promise(() => writeFile(configPath, BROKEN_CONFIG, "utf8"));
				yield* feature.onWatchedFiles([configPath]);
				// The broken config never builds a session; the dispose above already cleared what the old one published.
				assert.deepStrictEqual(published(notifications), [{ uri: alphaUri, diagnostics: [] }]);
				assert.isTrue(Option.isNone(yield* registry.sessionFor(alphaPath)));

				notifications.length = 0;
				yield* Effect.promise(() => writeFile(configPath, goodConfig, "utf8"));
				yield* feature.onDocumentEvent({ kind: "open", path: alphaPath, text: alphaBroken, version: 2 });
				handle = Option.getOrThrow(yield* registry.sessionFor(alphaPath));
				yield* TestClock.adjust("20 millis");
				yield* handle.scheduler.settle;
				assert.isTrue(
					published(notifications).some(
						(p) => p.uri === alphaUri && p.diagnostics.some((d) => d.code === "broken-links"),
					),
				);
			}).pipe(Effect.scoped, Effect.provide(platform)),
	);

	it.effect("(e) a watched non-config file change still schedules full and publishes (positive control)", () =>
		Effect.gen(function* () {
			const { registry, feature, notifications, alphaPath } = yield* setup();
			const alphaUri = LspUri.fromPath(alphaPath, URI_OPTIONS);
			const alphaBroken = BROKEN_LINK(yield* Effect.promise(() => readFile(alphaPath, "utf8")));

			// Changed on disk directly, bypassing didChange/overlay entirely: only a watched-files
			// fan-out (not a document event) can be what notices this edit.
			yield* Effect.promise(() => writeFile(alphaPath, alphaBroken, "utf8"));
			// A session has to exist before a watched-files fan-out has anything to iterate.
			yield* Effect.asVoid(registry.sessionFor(alphaPath));
			yield* feature.onWatchedFiles([alphaPath]);
			const handle = Option.getOrThrow(yield* registry.sessionFor(alphaPath));
			yield* TestClock.adjust("20 millis");
			yield* handle.scheduler.settle;
			assert.isTrue(
				published(notifications).some(
					(p) => p.uri === alphaUri && p.diagnostics.some((d) => d.code === "broken-links"),
				),
			);
		}).pipe(Effect.scoped, Effect.provide(platform)),
	);

	it.effect(
		"(f) an interrupt landing mid-send never desyncs `remember` from what the client received (discriminating: an interrupt that could land right after `remember` but before the send completes would drop the URI silently)",
		() =>
			Effect.gen(function* () {
				const { root } = yield* copyFixtureProject({ okfVersion: "0.3" });
				const alphaPath = join(root, "okf", "modules", "alpha.md");
				const alphaUri = LspUri.fromPath(alphaPath, URI_OPTIONS);
				const armed = yield* Ref.make(false);
				const started = yield* Deferred.make<void>();
				const gate = yield* Deferred.make<void>();
				const { transport, notifications } = makeBlockingTransport(alphaUri, armed, started, gate);
				const publisher = yield* makeRevalidatePublisher(transport, yield* makeDocumentMemory());
				const registry = yield* makeSessionRegistry({
					delay: "10 millis",
					maxWait: "10 seconds",
					onRevalidate: publisher.publish,
					onDispose: (handle) => publisher.clear(handle.bundleRoot),
				});
				yield* registry.setFolders([root]);

				const alphaOnDisk = yield* Effect.promise(() => readFile(alphaPath, "utf8"));
				const alphaBroken = BROKEN_LINK(alphaOnDisk);

				// A session owning alpha.md, driven directly (not through the diagnostics feature or its
				// scheduler): this isolates the exact mechanism finding 1 describes -- a fiber running
				// `publisher.publish` gets externally interrupted -- from the registry's own dispose timing,
				// which real filesystem I/O in `buildEntry` would make the interrupt's arrival non-deterministic
				// relative to the test's own steps.
				const handle = Option.getOrThrow(yield* registry.sessionFor(alphaPath));
				yield* handle.session.open(alphaPath, alphaBroken, 1);

				// First publish (unarmed): alpha has a broken link, so it becomes remembered non-empty.
				yield* publisher.publish(handle, "full");
				assert.isTrue(published(notifications).some((p) => p.uri === alphaUri && p.diagnostics.length > 0));

				notifications.length = 0;
				yield* handle.session.change(alphaPath, alphaOnDisk, 2);
				yield* Ref.set(armed, true);

				// Second publish: fixing alpha clears its diagnostics. Fork it so the test can interrupt it
				// mid-flight, exactly as `Scope.close` would interrupt the scheduler's chain fiber on a
				// rebuild or dispose.
				const publishFiber = yield* Effect.forkChild(publisher.publish(handle, "full"));
				yield* Deferred.await(started);

				// The send for alphaUri is in flight and blocked on `gate`; nothing has been recorded yet.
				assert.deepStrictEqual(published(notifications), []);

				// Request the interrupt now, with `startImmediately` so the request is delivered to
				// `publishFiber` before this fiber's next line runs, landing it squarely between the send and
				// `remember` (had the fix not made that span uninterruptible). Forked, since under the fix this
				// hangs until `gate` is released below.
				const interruptFiber = yield* Effect.forkChild(Fiber.interrupt(publishFiber), { startImmediately: true });

				// Release the blocked send: the fix's ordering (send, then remember, both uninterruptible)
				// means the notification always lands before the interrupt can take effect.
				yield* Deferred.succeed(gate, undefined);
				yield* Fiber.join(interruptFiber);

				// Exactly one [] for alphaUri. Under the pre-fix ordering (`remember` before the send), the
				// interrupt above would have landed while the fiber was suspended on `gate` -- an interruptible
				// point -- aborting the send after `remember` had already deleted alphaUri from the remembered
				// set: this assertion would then see zero publishes for alphaUri, not one.
				assert.deepStrictEqual(published(notifications), [{ uri: alphaUri, diagnostics: [] }]);
			}).pipe(Effect.scoped, Effect.provide(platform)),
	);

	it.effect(
		"(g) the same setup without an interrupt also yields exactly one [] for the cleared URI (positive control for (f))",
		() =>
			Effect.gen(function* () {
				const { root } = yield* copyFixtureProject({ okfVersion: "0.3" });
				const alphaPath = join(root, "okf", "modules", "alpha.md");
				const alphaUri = LspUri.fromPath(alphaPath, URI_OPTIONS);
				const armed = yield* Ref.make(false);
				const started = yield* Deferred.make<void>();
				const gate = yield* Deferred.make<void>();
				// Never armed, so `sendNotification` never blocks: the same wiring as (f), minus the interrupt.
				const { transport, notifications } = makeBlockingTransport(alphaUri, armed, started, gate);
				const publisher = yield* makeRevalidatePublisher(transport, yield* makeDocumentMemory());
				const registry = yield* makeSessionRegistry({
					delay: "10 millis",
					maxWait: "10 seconds",
					onRevalidate: publisher.publish,
					onDispose: (handle) => publisher.clear(handle.bundleRoot),
				});
				yield* registry.setFolders([root]);

				const alphaOnDisk = yield* Effect.promise(() => readFile(alphaPath, "utf8"));
				const alphaBroken = BROKEN_LINK(alphaOnDisk);

				const handle = Option.getOrThrow(yield* registry.sessionFor(alphaPath));
				yield* handle.session.open(alphaPath, alphaBroken, 1);
				yield* publisher.publish(handle, "full");
				assert.isTrue(published(notifications).some((p) => p.uri === alphaUri && p.diagnostics.length > 0));

				notifications.length = 0;
				yield* handle.session.change(alphaPath, alphaOnDisk, 2);
				yield* publisher.publish(handle, "full");

				assert.deepStrictEqual(published(notifications), [{ uri: alphaUri, diagnostics: [] }]);
			}).pipe(Effect.scoped, Effect.provide(platform)),
	);
	it.effect(
		"(h) two folders sharing one bundle root: removing the outer folder clears nothing and a later edit still publishes; removing the last folder clears it (control)",
		() =>
			Effect.gen(function* () {
				const { root, registry, feature, notifications, alphaPath } = yield* setup((root) => [root, join(root, "okf")]);
				const alphaOnDisk = yield* Effect.promise(() => readFile(alphaPath, "utf8"));
				const alphaUri = LspUri.fromPath(alphaPath, URI_OPTIONS);

				// README.md is the outer folder's own document: outside the bundle, so ignored, but it resolves
				// that folder onto the shared root.
				yield* feature.onDocumentEvent({
					kind: "open",
					path: join(root, "README.md"),
					text: yield* Effect.promise(() => readFile(join(root, "README.md"), "utf8")),
					version: 1,
				});
				yield* feature.onDocumentEvent({ kind: "open", path: alphaPath, text: BROKEN_LINK(alphaOnDisk), version: 1 });
				assert.strictEqual((yield* registry.sessions).length, 1);
				let handle = Option.getOrThrow(yield* registry.sessionFor(alphaPath));
				yield* TestClock.adjust("20 millis");
				yield* handle.scheduler.settle;
				assert.isTrue(published(notifications).some((p) => p.uri === alphaUri && p.diagnostics.length > 0));

				notifications.length = 0;
				yield* registry.removeFolders([root]);
				assert.deepStrictEqual(published(notifications), []);

				// A different broken link: the diagnostics change, so the surviving session publishes them.
				const otherBroken = alphaOnDisk.replace("See [Beta](beta.md).", "See [Elsewhere](elsewhere.md).");
				yield* feature.onDocumentEvent({ kind: "change", path: alphaPath, text: otherBroken, version: 2 });
				handle = Option.getOrThrow(yield* registry.sessionFor(alphaPath));
				yield* TestClock.adjust("20 millis");
				yield* handle.scheduler.settle;
				const afterEdit = published(notifications).filter((p) => p.uri === alphaUri);
				assert.strictEqual(afterEdit.length, 1);
				assert.isTrue((afterEdit[0]?.diagnostics.length ?? 0) > 0);

				notifications.length = 0;
				yield* registry.removeFolders([join(root, "okf")]);
				assert.deepStrictEqual(published(notifications), [{ uri: alphaUri, diagnostics: [] }]);
			}).pipe(Effect.scoped, Effect.provide(platform)),
	);

	it.effect(
		"(i) a config change with two folders sharing one bundle root rebuilds it once and publishes each changed file exactly once",
		() =>
			Effect.gen(function* () {
				const { root, registry, feature, notifications, disposed, alphaPath, betaPath, configPath } = yield* setup(
					(root) => [root, join(root, "okf")],
				);
				const baseConfig = yield* Effect.promise(() => readFile(configPath, "utf8"));
				const oldConfig = yield* Effect.promise(() => readFile(OLD_CONFIG_VARIANT_PATH, "utf8"));
				yield* Effect.promise(() => writeFile(configPath, oldConfig, "utf8"));
				const alphaUri = LspUri.fromPath(alphaPath, URI_OPTIONS);
				const betaUri = LspUri.fromPath(betaPath, URI_OPTIONS);

				yield* feature.onDocumentEvent({
					kind: "open",
					path: join(root, "README.md"),
					text: yield* Effect.promise(() => readFile(join(root, "README.md"), "utf8")),
					version: 1,
				});
				for (const path of [alphaPath, betaPath]) {
					yield* feature.onDocumentEvent({
						kind: "open",
						path,
						text: yield* Effect.promise(() => readFile(path, "utf8")),
						version: 1,
					});
				}
				assert.strictEqual((yield* registry.sessions).length, 1);
				let handle = Option.getOrThrow(yield* registry.sessionFor(alphaPath));
				yield* TestClock.adjust("20 millis");
				yield* handle.scheduler.settle;
				const initial = published(notifications);
				assert.isTrue(
					initial.some((p) => p.uri === alphaUri && p.diagnostics.some((d) => d.code === "status-missing")),
				);
				assert.isTrue(initial.some((p) => p.uri === betaUri && p.diagnostics.some((d) => d.code === "status-missing")));

				notifications.length = 0;
				yield* Effect.promise(() => writeFile(configPath, baseConfig, "utf8"));
				yield* feature.onWatchedFiles([configPath]);
				assert.deepStrictEqual(disposed, [join(root, "okf")]);
				assert.strictEqual((yield* registry.sessions).length, 1);
				handle = Option.getOrThrow(yield* registry.sessionFor(alphaPath));
				yield* TestClock.adjust("20 millis");
				yield* handle.scheduler.settle;

				const afterSwap = published(notifications);
				assert.deepStrictEqual(
					afterSwap.filter((p) => p.uri === alphaUri),
					[{ uri: alphaUri, diagnostics: [] }],
				);
				assert.deepStrictEqual(
					afterSwap.filter((p) => p.uri === betaUri),
					[{ uri: betaUri, diagnostics: [] }],
				);
			}).pipe(Effect.scoped, Effect.provide(platform)),
	);

	it.effect(
		"(local) a change to the local config file rebuilds the session and applies the override, as a project config change does",
		() =>
			Effect.gen(function* () {
				const { registry, feature, notifications, alphaPath, root } = yield* setup();
				const alphaUri = LspUri.fromPath(alphaPath, URI_OPTIONS);
				const localPath = join(root, ".okfit.local.toml");
				const alphaText = yield* Effect.promise(() => readFile(alphaPath, "utf8"));

				yield* feature.onDocumentEvent({ kind: "open", path: alphaPath, text: alphaText, version: 1 });
				let handle = Option.getOrThrow(yield* registry.sessionFor(alphaPath));
				yield* TestClock.adjust("20 millis");
				yield* handle.scheduler.settle;
				// the base fixture config turns status_missing off: nothing is published for alpha.md
				assert.isFalse(published(notifications).some((p) => p.uri === alphaUri && p.diagnostics.length > 0));

				const before = handle;
				yield* Effect.promise(() => writeFile(localPath, '[lint]\nstatus_missing = "warn"\n', "utf8"));
				yield* feature.onWatchedFiles([localPath]);
				handle = Option.getOrThrow(yield* registry.sessionFor(alphaPath));
				assert.notStrictEqual(handle, before, "the local file event must rebuild the session");
				yield* TestClock.adjust("20 millis");
				yield* handle.scheduler.settle;
				assert.isTrue(
					published(notifications).some(
						(p) => p.uri === alphaUri && p.diagnostics.some((d) => d.code === "status-missing"),
					),
				);
			}).pipe(Effect.scoped, Effect.provide(platform)),
	);
});

describe("following a bundle set's changes", () => {
	const ORDERS = "mounts/notes/api/endpoints/orders.md";
	const API_CONFIG = "mounts/notes/api/okfit.toml";
	const referenceCodes = (p: { readonly diagnostics: ReadonlyArray<{ readonly code?: string | number }> }) =>
		p.diagnostics.map((d) => String(d.code)).filter((code) => code.startsWith("reference-"));

	it.live(
		"deleting a mounted bundle releases its session",
		() =>
			Effect.gen(function* () {
				const h = yield* makeSetHarness;
				yield* h.open("mounts/knowledge/infra/metrics/uptime.md");
				yield* h.open(ORDERS);
				yield* h.drainUntil((p) => referenceCodes(p).length > 0, "20 seconds");
				yield* Effect.promise(() => rm(join(h.root, "mounts/knowledge/infra"), { recursive: true, force: true }));
				yield* h.watch("mounts/knowledge/infra/okfit.toml");
				const dropped = yield* h.nextNotification(
					(n) =>
						n.method === "okfit/bundleChanged" &&
						(n.params as { rootUri: string; reason: string }).reason === "dropped" &&
						(n.params as { rootUri: string }).rootUri === h.uriOf("mounts/knowledge/infra"),
					"20 seconds",
				);
				assert.strictEqual(dropped.method, "okfit/bundleChanged");
			}).pipe(Effect.scoped),
		30_000,
	);

	it.live(
		"dropping a reference from a mounted bundle's config clears its lint, rebuilding only that bundle",
		() =>
			Effect.gen(function* () {
				const h = yield* makeSetHarness;
				yield* h.open(ORDERS);
				const first = yield* h.drainUntil((p) => referenceCodes(p).includes("reference-not-mounted"), "20 seconds");
				assert.strictEqual(first.uri, h.uriOf(ORDERS));
				const config = yield* Effect.promise(() => readFile(join(h.root, API_CONFIG), "utf8"));
				const without = config.replace(/\[references\.phantom\][^[]*/u, "");
				yield* Effect.promise(() => writeFile(join(h.root, API_CONFIG), without, "utf8"));
				yield* h.watch(API_CONFIG);
				const after = yield* h.drainUntil(
					(p) => p.uri === h.uriOf(ORDERS) && !referenceCodes(p).includes("reference-not-mounted"),
					"20 seconds",
				);
				assert.isFalse(referenceCodes(after).includes("reference-not-mounted"));
				const droppedFor = (relative: string) => (n: { readonly method: string; readonly params: unknown }) =>
					n.method === "okfit/bundleChanged" &&
					(n.params as { reason: string }).reason === "dropped" &&
					(n.params as { rootUri: string }).rootUri === h.uriOf(relative);
				yield* h.nextNotification(droppedFor("mounts/notes/api"), "5 seconds");
				const other = yield* Effect.flip(h.nextNotification(droppedFor("okf"), "500 millis"));
				assert.strictEqual(other, "no notification");
			}).pipe(Effect.scoped),
		30_000,
	);

	it.live(
		"a command that finds a bundle's entry changed carries its open buffers into the rebuilt session and republishes it",
		() =>
			Effect.gen(function* () {
				const INFRA = "mounts/knowledge/infra/decisions/shared.md";
				const h = yield* makeSetHarness;
				yield* h.open(INFRA);
				yield* h.loaded("mounts/knowledge/infra");
				// An unsaved buffer with a dangling link: only the session's overlay has it, the disk does not.
				const unsaved = `${yield* h.read(INFRA)}\nSee [Nowhere](nowhere.md).\n`;
				yield* notify(h.client, "textDocument/didChange", {
					textDocument: { uri: h.uriOf(INFRA), version: 2 },
					contentChanges: [{ text: unsaved }],
				});
				const isBroken = (p: Published) =>
					p.uri === h.uriOf(INFRA) && p.diagnostics.some((d) => d.code === "broken-links");
				yield* h.drainUntil(isBroken, "20 seconds");
				// The access changes on disk with no watched-file event; the next command resolves the set and sees it.
				const config = yield* h.read(".config/okfit.toml");
				yield* Effect.promise(() =>
					writeFile(join(h.root, ".config/okfit.toml"), config.replace('access = "read"', 'access = "read-write"')),
				);
				yield* Effect.exit(
					Effect.tryPromise(() =>
						h.client.sendRequest("workspace/executeCommand", {
							command: "okfit.lsp.setStatus",
							arguments: [h.uriOf("mounts/notes/broken/x.md"), "draft"],
						}),
					),
				);
				// The old session's diagnostics are cleared, then the rebuilt one revalidates the unsaved buffer again.
				yield* h.drainUntil((p) => p.uri === h.uriOf(INFRA) && p.diagnostics.length === 0, "20 seconds");
				yield* h.drainUntil(isBroken, "20 seconds");
			}).pipe(Effect.scoped),
		30_000,
	);
});
