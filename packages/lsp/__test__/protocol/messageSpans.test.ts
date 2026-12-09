import { assert, describe, it } from "@effect/vitest";
import { SpanCapture } from "@effected/plugin/testing";
import { Effect, Exit, Option } from "effect";
import { LspError } from "../../src/errors.js";
import { withMessageSpans } from "../../src/protocol/messageSpans.js";
import type { InitializeResult } from "../../src/protocol/types.js";
import { makeServingTransport } from "../utils/fakeTransport.js";
import { METHOD_KEY, NOTIFICATION_SPAN, REQUEST_SPAN } from "../utils/messageSpans.js";

const RESULT: InitializeResult = { capabilities: {} };

/** A decorated serving transport with one handler of each kind registered, each opening a span of its own. */
const registered = Effect.gen(function* () {
	const fake = makeServingTransport();
	const transport = withMessageSpans(fake.transport);
	yield* transport.onInitialize(() => Effect.succeed(RESULT).pipe(Effect.withSpan("Test.initialize")));
	yield* transport.onInitialized(() => Effect.void.pipe(Effect.withSpan("Test.initialized")));
	yield* transport.onShutdown(() => Effect.void.pipe(Effect.withSpan("Test.shutdown")));
	yield* transport.onRequest("test/answer", () => Effect.succeed(42).pipe(Effect.withSpan("Test.answer")));
	yield* transport.onRequest("test/fail", () => Effect.fail(new LspError({ code: -32602, message: "no" })));
	yield* transport.onNotification("test/note", () => Effect.void.pipe(Effect.withSpan("Test.note")));
	return fake;
});

describe("withMessageSpans", () => {
	it.effect("runs initialize, shutdown and every request under one server-kind request span naming its method", () =>
		Effect.gen(function* () {
			const { spans } = yield* SpanCapture.run(
				Effect.gen(function* () {
					const fake = yield* registered;
					yield* fake.request("initialize", {});
					yield* fake.request("test/answer", { secret: "PARAMS" });
					yield* fake.request("shutdown");
				}),
			);
			const requests = spans.filter((span) => span.name === REQUEST_SPAN);
			assert.deepStrictEqual(
				requests.map((span) => span.attributes.get(METHOD_KEY)),
				["initialize", "test/answer", "shutdown"],
			);
			for (const span of requests) {
				assert.strictEqual(span.kind, "server");
				assert.strictEqual(span.outcome, "success");
				// The method and nothing else: no params, no request id.
				assert.deepStrictEqual([...span.attributes.keys()], [METHOD_KEY]);
			}
		}),
	);

	it.effect("a handler's own span is a child of its request span", () =>
		Effect.gen(function* () {
			const { spans } = yield* SpanCapture.run(
				Effect.gen(function* () {
					const fake = yield* registered;
					yield* fake.request("initialize", {});
					yield* fake.request("test/answer");
					yield* fake.request("shutdown");
				}),
			);
			for (const name of ["Test.initialize", "Test.answer", "Test.shutdown"]) {
				const own = spans.find((span) => span.name === name);
				assert.isDefined(own, name);
				if (own === undefined) continue;
				assert.deepStrictEqual(SpanCapture.ancestorNames(spans, own), [REQUEST_SPAN], name);
			}
		}),
	);

	it.effect("two sequential requests are two roots, not nested", () =>
		Effect.gen(function* () {
			const { spans } = yield* SpanCapture.run(
				Effect.gen(function* () {
					const fake = yield* registered;
					yield* fake.request("test/answer");
					yield* fake.request("test/answer");
				}),
			);
			const requests = spans.filter((span) => span.name === REQUEST_SPAN);
			assert.strictEqual(requests.length, 2);
			for (const span of requests) assert.isTrue(Option.isNone(span.parentSpanId));
		}),
	);

	it.effect("a failing request ends its span failed with the error's tag and no message", () =>
		Effect.gen(function* () {
			const { spans } = yield* SpanCapture.run(
				Effect.gen(function* () {
					const fake = yield* registered;
					const exit = yield* Effect.exit(fake.request("test/fail"));
					assert.isTrue(Exit.isFailure(exit));
				}),
			);
			const span = spans.find((candidate) => candidate.name === REQUEST_SPAN);
			assert.isDefined(span);
			assert.strictEqual(span?.outcome, "failure");
			assert.strictEqual(span?.attributes.get(METHOD_KEY), "test/fail");
			assert.strictEqual(span?.attributes.get("error.type"), "LspError");
			assert.deepStrictEqual([...(span?.attributes.keys() ?? [])].sort(), ["effected.lsp.method", "error.type"].sort());
		}),
	);

	it.effect("initialized runs under one notification span; onNotification handlers are left as registered", () =>
		Effect.gen(function* () {
			const { spans } = yield* SpanCapture.run(
				Effect.gen(function* () {
					const fake = yield* registered;
					yield* fake.notify("initialized");
					// Queued notifications are spanned where their work runs (`serve`'s queue), not here: the decorator
					// cannot know when the work behind a handler that only enqueues runs.
					yield* fake.notify("test/note");
				}),
			);
			const notifications = spans.filter((span) => span.name === NOTIFICATION_SPAN);
			assert.deepStrictEqual(
				notifications.map((span) => span.attributes.get(METHOD_KEY)),
				["initialized"],
			);
			const own = spans.find((span) => span.name === "Test.initialized");
			if (own === undefined) return assert.fail("no Test.initialized span");
			assert.deepStrictEqual(SpanCapture.ancestorNames(spans, own), [NOTIFICATION_SPAN]);
			const note = spans.find((span) => span.name === "Test.note");
			if (note === undefined) return assert.fail("no Test.note span");
			assert.deepStrictEqual(SpanCapture.ancestorNames(spans, note), []);
		}),
	);
});
