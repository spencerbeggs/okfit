import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { ApplyWorkspaceEditParams, ApplyWorkspaceEditResult } from "../../src/protocol/types.js";
import { loadedContentDigest, withBinding } from "../utils/digest.js";
import type { ServeHarness } from "../utils/harness.js";
import { makeServeHarness, request } from "../utils/harness.js";
import { testPlatform, testPlatformWithIdentity } from "../utils/platform.js";
import { applyDocumentEdits, applyTextEdit, documentVersion, singleDocumentEdit } from "../utils/textEdits.js";

/**
 * `registerCommands`, task 4 of the LSP-actions plan. Against a full
 * `serve()` harness (`makeServeHarness`), same posture as
 * `actions.test.ts`: `it.live`, the harness's scheduler runs on real elapsed
 * time, not the virtual clock.
 */

const identityPlatform = testPlatformWithIdentity();
const noIdentityPlatform = testPlatform();

/** `"human:fixture-author"`, `testPlatformWithIdentity`'s resolved actor (email local part). */
const FIXTURE_ACTOR = "human:fixture-author";

const GENERATED = `generated:\n  by: "${FIXTURE_ACTOR}"\n  at: "2026-01-01T00:00:00Z"`;

const STABLE_SOURCE = `---
type: Module
title: Stable Concept
description: A concept with no status field, defaulting to stable.
${GENERATED}
---

# Stable Concept

Used only by \`registerCommands\`'s own tests.
`;

const DRAFT_SOURCE = `---
type: Module
title: Draft Concept
description: A draft concept.
status: draft
${GENERATED}
---

# Draft Concept
`;

/** A stable concept whose title holds an unpaired surrogate (a YAML escape): its content cannot be hashed (okfit#327). */
const UNHASHABLE_SOURCE = STABLE_SOURCE.replace("title: Stable Concept", 'title: "x\\uD800"');

const DEPRECATED_SOURCE = DRAFT_SOURCE.replace("status: draft", "status: deprecated").replaceAll("Draft", "Deprecated");

const executeCommand = <R>(client: Parameters<typeof request>[0], command: string, args: ReadonlyArray<unknown>) =>
	request<R>(client, "workspace/executeCommand", { command, arguments: args });

/** `client.sendRequest`, but resolved as a JSON-RPC failure `{ code, message }` rather than throwing. */
const executeCommandFailure = (client: Parameters<typeof request>[0], command: string, args: ReadonlyArray<unknown>) =>
	Effect.tryPromise({
		try: () => client.sendRequest("workspace/executeCommand", { command, arguments: args }),
		catch: (error) => error as { readonly code: number; readonly message: string },
	}).pipe(Effect.flip);

/** The `WorkspaceEdit` of the `index`th `workspace/applyEdit` the harness's client received. */
const appliedEdit = (h: ServeHarness, index: number): ApplyWorkspaceEditParams["edit"] => {
	const received = h.serverRequests[index];
	if (received === undefined) throw new Error(`no server request #${index}`);
	return (received.params as ApplyWorkspaceEditParams).edit;
};

describe("registerCommands", () => {
	it.live(
		"okfit.lsp.setStatus sends one workspace/applyEdit that sets the concept's status, and answers the client's result",
		() =>
			Effect.gen(function* () {
				const h = yield* makeServeHarness({ platform: noIdentityPlatform });
				yield* Effect.promise(() => writeFile(join(h.root, "okf", "modules", "stable.md"), STABLE_SOURCE, "utf8"));
				yield* h.initialize;
				yield* h.open("okf/modules/stable.md");
				yield* h.nextPublish();

				const uri = h.uriOf("okf/modules/stable.md");
				const result = yield* executeCommand<ApplyWorkspaceEditResult>(h.client, "okfit.lsp.setStatus", [
					uri,
					"deprecated",
				]);

				assert.deepStrictEqual(result, { applied: true });
				assert.strictEqual(h.serverRequests.length, 1);
				const [applyEdit1] = h.serverRequests;
				assert.strictEqual(applyEdit1?.method, "workspace/applyEdit");
				const params = applyEdit1?.params as ApplyWorkspaceEditParams;
				const change = singleDocumentEdit(params.edit, uri);
				assert.strictEqual(change.version, 1);
				assert.strictEqual(
					applyTextEdit(STABLE_SOURCE, change.edit),
					STABLE_SOURCE.replace("title: Stable Concept\n", "title: Stable Concept\nstatus: deprecated\n"),
				);
			}).pipe(Effect.scoped),
	);

	it.live("okfit.lsp.setStatus carries the client's applyEdit failure verbatim, no error", () =>
		Effect.gen(function* () {
			const h = yield* makeServeHarness({ platform: noIdentityPlatform });
			yield* Effect.promise(() => writeFile(join(h.root, "okf", "modules", "stable.md"), STABLE_SOURCE, "utf8"));
			h.onServerRequest("workspace/applyEdit", () => ({ applied: false, failureReason: "nope" }));
			yield* h.initialize;
			yield* h.open("okf/modules/stable.md");
			yield* h.nextPublish();

			const uri = h.uriOf("okf/modules/stable.md");
			const result = yield* executeCommand<ApplyWorkspaceEditResult>(h.client, "okfit.lsp.setStatus", [
				uri,
				"deprecated",
			]);

			assert.deepStrictEqual(result, { applied: false, failureReason: "nope" });
		}).pipe(Effect.scoped),
	);

	it.live("okfit.lsp.markVerified on a draft fails with a message naming it a draft", () =>
		Effect.gen(function* () {
			const h = yield* makeServeHarness({ platform: identityPlatform });
			yield* Effect.promise(() => writeFile(join(h.root, "okf", "modules", "draft.md"), DRAFT_SOURCE, "utf8"));
			yield* h.initialize;
			yield* h.open("okf/modules/draft.md");
			yield* h.nextPublish();

			const uri = h.uriOf("okf/modules/draft.md");
			const failure = yield* executeCommandFailure(h.client, "okfit.lsp.markVerified", [uri]);

			assert.include(failure.message, "draft");
		}).pipe(Effect.scoped),
	);

	it.live("okfit.lsp.markVerified on a deprecated concept fails with a message naming it deprecated", () =>
		Effect.gen(function* () {
			const h = yield* makeServeHarness({ platform: identityPlatform });
			yield* Effect.promise(() =>
				writeFile(join(h.root, "okf", "modules", "deprecated.md"), DEPRECATED_SOURCE, "utf8"),
			);
			yield* h.initialize;
			yield* h.open("okf/modules/deprecated.md");
			yield* h.nextPublish();

			const uri = h.uriOf("okf/modules/deprecated.md");
			const failure = yield* executeCommandFailure(h.client, "okfit.lsp.markVerified", [uri]);

			assert.include(failure.message, "deprecated");
		}).pipe(Effect.scoped),
	);

	it.live("okfit.lsp.markVerified on content that cannot be hashed fails naming the field, sending no applyEdit", () =>
		Effect.gen(function* () {
			const h = yield* makeServeHarness({ platform: identityPlatform });
			yield* Effect.promise(() =>
				writeFile(join(h.root, "okf", "modules", "unhashable.md"), UNHASHABLE_SOURCE, "utf8"),
			);
			yield* h.initialize;
			yield* h.open("okf/modules/unhashable.md");
			yield* h.nextPublish();

			const uri = h.uriOf("okf/modules/unhashable.md");
			const failure = yield* executeCommandFailure(h.client, "okfit.lsp.markVerified", [uri]);

			assert.strictEqual(failure.code, -32803);
			assert.include(failure.message, "title cannot be hashed");
			assert.strictEqual(h.serverRequests.length, 0);
		}).pipe(Effect.scoped),
	);

	it.live(
		"okfit.lsp.markVerified on a stable concept with a resolved identity sends one applyEdit carrying the actor (positive control)",
		() =>
			Effect.gen(function* () {
				const h = yield* makeServeHarness({ platform: identityPlatform });
				yield* Effect.promise(() => writeFile(join(h.root, "okf", "modules", "stable.md"), STABLE_SOURCE, "utf8"));
				yield* h.initialize;
				yield* h.open("okf/modules/stable.md");
				yield* h.nextPublish();

				const uri = h.uriOf("okf/modules/stable.md");
				const result = yield* executeCommand<ApplyWorkspaceEditResult>(h.client, "okfit.lsp.markVerified", [uri]);

				assert.deepStrictEqual(result, { applied: true });
				assert.strictEqual(h.serverRequests.length, 1);
				const [applyEdit1] = h.serverRequests;
				const params = applyEdit1?.params as ApplyWorkspaceEditParams;
				const change = singleDocumentEdit(params.edit, uri);
				assert.strictEqual(change.version, 1);
				assert.include(applyTextEdit(STABLE_SOURCE, change.edit), "human:");
			}).pipe(Effect.scoped),
	);

	for (const [eolName, eol] of [
		["LF", "\n"],
		["CRLF", "\r\n"],
	] as const) {
		it.live(
			`setStatus and markVerified on a BOM buffer send buffer-coordinate edits that keep the BOM (${eolName})`,
			() =>
				Effect.gen(function* () {
					const h = yield* makeServeHarness({ platform: identityPlatform });
					const plain = STABLE_SOURCE.replaceAll("\n", eol);
					const source = `\uFEFF${plain}`;
					yield* Effect.promise(() => writeFile(join(h.root, "okf", "modules", "bom.md"), source, "utf8"));
					yield* h.initialize;
					yield* h.open("okf/modules/bom.md", source);
					yield* h.nextPublish();
					const uri = h.uriOf("okf/modules/bom.md");

					yield* executeCommand<ApplyWorkspaceEditResult>(h.client, "okfit.lsp.setStatus", [uri, "deprecated"]);
					const statusEdit = singleDocumentEdit(appliedEdit(h, 0), uri);
					const withStatus = applyTextEdit(source, statusEdit.edit);
					assert.isTrue(withStatus.startsWith("\uFEFF"));
					assert.include(withStatus, `status: deprecated${eol}`);

					yield* executeCommand<ApplyWorkspaceEditResult>(h.client, "okfit.lsp.markVerified", [uri]);
					const verified = applyDocumentEdits(source, appliedEdit(h, 1), uri);
					assert.isTrue(verified.startsWith("\uFEFF"));
					// the loader hashes the text without the BOM, so the binding is the BOM-less file's digest.
					const bound = /content: ([0-9a-f]+)/.exec(verified)?.[1];
					assert.strictEqual(bound, yield* loadedContentDigest(plain));
				}).pipe(Effect.scoped),
		);
	}

	it.live("okfit.lsp.verifyAndMarkStable on a draft sends one applyEdit setting status: stable and the actor", () =>
		Effect.gen(function* () {
			const h = yield* makeServeHarness({ platform: identityPlatform });
			yield* Effect.promise(() => writeFile(join(h.root, "okf", "modules", "draft.md"), DRAFT_SOURCE, "utf8"));
			yield* h.initialize;
			yield* h.open("okf/modules/draft.md");
			yield* h.nextPublish();

			const uri = h.uriOf("okf/modules/draft.md");
			const result = yield* executeCommand<ApplyWorkspaceEditResult>(h.client, "okfit.lsp.verifyAndMarkStable", [uri]);

			assert.deepStrictEqual(result, { applied: true });
			assert.strictEqual(h.serverRequests.length, 1);
			const params = h.serverRequests[0]?.params as ApplyWorkspaceEditParams;
			assert.strictEqual(params.label, "Mark verified and stable");
			const version = documentVersion(params.edit);
			assert.strictEqual(version, 1);
			const out = applyDocumentEdits(DRAFT_SOURCE, params.edit, uri);
			assert.include(out, "status: stable\n");
			assert.notInclude(out, "status: draft");
			assert.include(out, `verified:\n  - by: ${FIXTURE_ACTOR}\n`);
		}).pipe(Effect.scoped),
	);

	it.live("okfit.lsp.verifyAndMarkStable on a non-draft concept fails NotADraft and sends nothing", () =>
		Effect.gen(function* () {
			const h = yield* makeServeHarness({ platform: identityPlatform });
			yield* Effect.promise(() => writeFile(join(h.root, "okf", "modules", "stable.md"), STABLE_SOURCE, "utf8"));
			yield* h.initialize;
			yield* h.open("okf/modules/stable.md");
			yield* h.nextPublish();

			const failure = yield* executeCommandFailure(h.client, "okfit.lsp.verifyAndMarkStable", [
				h.uriOf("okf/modules/stable.md"),
			]);
			assert.include(failure.message, "use Mark verified");
			assert.strictEqual(h.serverRequests.length, 0);
		}).pipe(Effect.scoped),
	);

	it.live("okfit.lsp.verifyAndMarkStable on a status outside the vocabulary is refused and sends nothing", () =>
		Effect.gen(function* () {
			const h = yield* makeServeHarness({ platform: identityPlatform });
			yield* Effect.promise(() =>
				writeFile(
					join(h.root, "okf", "modules", "archived.md"),
					STABLE_SOURCE.replace("title:", "status: archived\ntitle:"),
					"utf8",
				),
			);
			yield* h.initialize;
			yield* h.open("okf/modules/archived.md");
			yield* h.nextPublish();

			const failure = yield* executeCommandFailure(h.client, "okfit.lsp.verifyAndMarkStable", [
				h.uriOf("okf/modules/archived.md"),
			]);
			assert.include(failure.message, '"archived"');
			assert.include(failure.message, "set the status first");
			assert.strictEqual(h.serverRequests.length, 0);
		}).pipe(Effect.scoped),
	);

	it.live("okfit.lsp.verifyAndMarkStable on a draft already verified by the actor fails AlreadyVerified", () =>
		Effect.gen(function* () {
			const h = yield* makeServeHarness({ platform: identityPlatform });
			const source = yield* withBinding(
				DRAFT_SOURCE.replace(
					"status: draft\n",
					`status: draft\nverified:\n  - by: "${FIXTURE_ACTOR}"\n    at: "2026-01-01T00:00:00Z"\n`,
				),
				FIXTURE_ACTOR,
				"2026-01-01T00:00:00Z",
			);
			yield* Effect.promise(() => writeFile(join(h.root, "okf", "modules", "draft.md"), source, "utf8"));
			yield* h.initialize;
			yield* h.open("okf/modules/draft.md");
			yield* h.nextPublish();

			const failure = yield* executeCommandFailure(h.client, "okfit.lsp.verifyAndMarkStable", [
				h.uriOf("okf/modules/draft.md"),
			]);
			assert.strictEqual(failure.message, `already verified by ${FIXTURE_ACTOR}`);
		}).pipe(Effect.scoped),
	);

	it.live(
		"okfit.lsp.verifyAndMarkStable on a concept last changed in the future fails NotCurrent and applies nothing",
		() =>
			Effect.gen(function* () {
				const h = yield* makeServeHarness({ platform: identityPlatform });
				yield* Effect.promise(() =>
					writeFile(
						join(h.root, "okf", "modules", "draft.md"),
						DRAFT_SOURCE.replace(/at: "[^"]*"/, 'at: "2999-01-01T00:00:00Z"'),
						"utf8",
					),
				);
				yield* h.initialize;
				yield* h.open("okf/modules/draft.md");
				yield* h.nextPublish();
				const failure = yield* executeCommandFailure(h.client, "okfit.lsp.verifyAndMarkStable", [
					h.uriOf("okf/modules/draft.md"),
				]);
				assert.include(failure.message, "2999-01-01T00:00:00Z");
				assert.include(failure.message, "would not count");
				assert.strictEqual(h.serverRequests.length, 0);
			}).pipe(Effect.scoped),
	);

	it.live("okfit.lsp.verifyAndMarkStable with bad arguments fails with the argument message", () =>
		Effect.gen(function* () {
			const h = yield* makeServeHarness({ platform: identityPlatform });
			yield* h.initialize;
			const failure = yield* executeCommandFailure(h.client, "okfit.lsp.verifyAndMarkStable", []);
			assert.strictEqual(failure.code, -32602);
			assert.include(failure.message, "okfit.lsp.verifyAndMarkStable expects [uri]");
		}).pipe(Effect.scoped),
	);

	it.live(
		"a buffer changed within the debounce window: setStatus then markVerified compute against the new text and carry its version, and a second markVerified sees the first",
		() =>
			Effect.gen(function* () {
				// A debounce far longer than the test: no change below is revalidated, so the session's snapshot
				// still holds the opened text throughout while the buffer moves on.
				const h = yield* makeServeHarness({ platform: identityPlatform, delay: "400 millis" });
				yield* Effect.promise(() => writeFile(join(h.root, "okf", "modules", "stable.md"), STABLE_SOURCE, "utf8"));
				yield* h.initialize;
				yield* h.open("okf/modules/stable.md");
				yield* h.nextPublish();
				const uri = h.uriOf("okf/modules/stable.md");

				yield* executeCommand<ApplyWorkspaceEditResult>(h.client, "okfit.lsp.setStatus", [uri, "stable"]);
				const statusChange = singleDocumentEdit(appliedEdit(h, 0), uri);
				// The client applies the edit: the buffer gains a line above where `verified` goes.
				const afterStatus = applyTextEdit(STABLE_SOURCE, statusChange.edit);
				yield* h.change("okf/modules/stable.md", afterStatus, 2);
				yield* Effect.sleep("50 millis");

				yield* executeCommand<ApplyWorkspaceEditResult>(h.client, "okfit.lsp.markVerified", [uri]);
				const verifyChange = singleDocumentEdit(appliedEdit(h, 1), uri);
				assert.strictEqual(verifyChange.version, 2);
				const afterVerify = applyTextEdit(afterStatus, verifyChange.edit);
				assert.match(
					afterVerify,
					/\nstatus: stable\n[\s\S]*\nverified:\n {2}- by: human:fixture-author\n {4}at: \S+\nx-okfit-integrity:\n {2}verified:\n {4}by: human:fixture-author\n {4}at: \S+\n {4}content: [0-9a-f]{16}\n---\n/,
				);
				yield* h.change("okf/modules/stable.md", afterVerify, 3);
				yield* Effect.sleep("50 millis");

				const failure = yield* executeCommandFailure(h.client, "okfit.lsp.markVerified", [uri]);
				assert.strictEqual(failure.message, "already verified by human:fixture-author");
				assert.strictEqual(h.serverRequests.length, 2);
			}).pipe(Effect.scoped),
	);

	it.live('okfit.lsp.setStatus [uri, "bogus"] fails with the argument message', () =>
		Effect.gen(function* () {
			const h = yield* makeServeHarness({ platform: noIdentityPlatform });
			yield* Effect.promise(() => writeFile(join(h.root, "okf", "modules", "stable.md"), STABLE_SOURCE, "utf8"));
			yield* h.initialize;
			yield* h.open("okf/modules/stable.md");
			yield* h.nextPublish();

			const uri = h.uriOf("okf/modules/stable.md");
			const failure = yield* executeCommandFailure(h.client, "okfit.lsp.setStatus", [uri, "bogus"]);

			assert.strictEqual(failure.message, "okfit.lsp.setStatus expects [uri, status]");
		}).pipe(Effect.scoped),
	);

	it.live("an unknown command fails", () =>
		Effect.gen(function* () {
			const h = yield* makeServeHarness({ platform: noIdentityPlatform });
			yield* h.initialize;

			const failure = yield* executeCommandFailure(h.client, "okfit.doesNotExist", []);

			assert.include(failure.message, "okfit.doesNotExist");
		}).pipe(Effect.scoped),
	);

	it.live("okfit.lsp.revalidate [] revalidates every live session and lists its root URI", () =>
		Effect.gen(function* () {
			const h = yield* makeServeHarness({ platform: noIdentityPlatform });
			yield* Effect.promise(() => writeFile(join(h.root, "okf", "modules", "stable.md"), STABLE_SOURCE, "utf8"));
			yield* h.initialize;
			yield* h.open("okf/modules/stable.md");
			// Drain `didOpen`'s own publish + bundleChanged first (the positive control that
			// a session already exists), so the assertions below are `okfit.lsp.revalidate`'s own.
			yield* h.nextPublish();
			yield* h.nextNotification((notification) => notification.method === "okfit/bundleChanged");

			const result = yield* executeCommand<{ readonly roots: ReadonlyArray<string> }>(
				h.client,
				"okfit.lsp.revalidate",
				[],
			);

			assert.deepStrictEqual(result.roots, [h.uriOf("okf")]);
			// The diagnostic set is unchanged, so no second publish fires (Publishing
			// rules: only a changed set republishes) -- but `okfit/bundleChanged` fires
			// for every completed revalidate regardless.
			yield* h.nextNotification((notification) => notification.method === "okfit/bundleChanged");
		}).pipe(Effect.scoped),
	);

	it.live("okfit.lsp.revalidate [otherRootUri] for an unknown root answers `{ roots: [] }`", () =>
		Effect.gen(function* () {
			const h = yield* makeServeHarness({ platform: noIdentityPlatform });
			yield* Effect.promise(() => writeFile(join(h.root, "okf", "modules", "stable.md"), STABLE_SOURCE, "utf8"));
			yield* h.initialize;
			yield* h.open("okf/modules/stable.md");
			yield* h.nextPublish();

			const result = yield* executeCommand<{ readonly roots: ReadonlyArray<string> }>(
				h.client,
				"okfit.lsp.revalidate",
				["file:///not/a/known/root"],
			);

			assert.deepStrictEqual(result.roots, []);
		}).pipe(Effect.scoped),
	);
});
