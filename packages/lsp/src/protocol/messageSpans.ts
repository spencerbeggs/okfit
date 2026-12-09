import { LspTrace } from "@effected/lsp";
import type { Effect } from "effect";
import type { LspError } from "../errors.js";
import type { LspTransportShape } from "./LspTransport.js";

/**
 * Wraps the handlers a transport is given in the kit's per-message spans, so every request the server answers (and
 * `initialized`) runs under one `LspTrace` span naming its method and nothing from its params. This is the one place
 * every request handler passes through: `initialize`, `shutdown` and everything registered through `onRequest`, on
 * any transport, the in-process fakes of the tests included.
 *
 * `onNotification` is passed through unchanged. A handler registered there only enqueues its work, and a span around
 * the enqueue would end before the work began, so `serve` opens the notification span where the queued unit runs
 * (`server.ts`, `enqueueNotification`). `exit` and the transport's own input-ended sentinel never reach the seam, and a `$/`
 * message is the library's own: none is wrapped.
 *
 * The span follows the fiber's current span, so a transport that runs its handlers on a fiber holding a process-long
 * span would put every message in one trace. The reference transport runs them on fibers of its own, under no span.
 *
 * @internal
 */
export const withMessageSpans = (transport: LspTransportShape): LspTransportShape => ({
	...transport,
	onInitialize: (handler) => transport.onInitialize((params) => LspTrace.request(handler(params), "initialize")),
	onInitialized: (handler) => transport.onInitialized(() => LspTrace.notification(handler(), "initialized")),
	onShutdown: (handler) => transport.onShutdown(() => LspTrace.request(handler(), "shutdown")),
	onRequest: <P, R>(method: string, handler: (params: P) => Effect.Effect<R, LspError>) =>
		transport.onRequest<P, R>(method, (params) => LspTrace.request(handler(params), method)),
});
