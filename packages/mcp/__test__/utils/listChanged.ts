import type { JsonRpcMessage, McpTestFailure } from "@effected/mcp-kit/testing";
import { Effect, Fiber } from "effect";

export const LIST_CHANGED = "notifications/resources/list_changed";

/** What the counter needs of a harness: the outbound wait and a request whose response orders after earlier frames. */
export interface Announcements {
	readonly awaitOutboundMethod: (method: string) => Effect.Effect<JsonRpcMessage, McpTestFailure>;
	readonly ping: Effect.Effect<JsonRpcMessage, McpTestFailure>;
}

/**
 * How many `notifications/resources/list_changed` the server has written that the harness has not consumed. Each round
 * waits for one in a fiber, sends `ping`s whose responses the server writes after any notification already announced,
 * and counts the fiber if it finished. No clock is read, so it runs under `it.effect`'s virtual one. It consumes what
 * it counts: a second call answers only what came after the first.
 */
export const listChangedCount = (harness: Announcements) =>
	Effect.gen(function* () {
		let count = 0;
		while (true) {
			const waiting = yield* Effect.forkChild(harness.awaitOutboundMethod(LIST_CHANGED));
			for (let barrier = 0; barrier < 3; barrier++) yield* harness.ping;
			for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow;
			if (waiting.pollUnsafe() === undefined) {
				yield* Fiber.interrupt(waiting);
				return count;
			}
			count++;
		}
	});
