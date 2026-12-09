import type { IncomingMessage } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** One request the collector answered: its path and its parsed JSON body (the raw text when it is not JSON). */
export interface CollectedRequest {
	readonly path: string;
	readonly body: unknown;
}

/**
 * A loopback OTLP collector: an HTTP server on `127.0.0.1` and an ephemeral port that answers `200 {}` to every POST
 * and records the parsed JSON body. `requests` is live: it grows as requests arrive, in arrival order.
 */
export interface Collector {
	/** The base URL to put in `OTEL_EXPORTER_OTLP_ENDPOINT`. */
	readonly url: string;
	/** Every request received so far. */
	readonly requests: ReadonlyArray<CollectedRequest>;
	/** Stops accepting connections and drops the open ones. */
	readonly close: () => Promise<void>;
}

/** A span as the OTLP/JSON traces payload carries it, reduced to what the tests assert on. */
export interface CollectedSpan {
	readonly name: string;
	readonly serviceName: string | undefined;
	readonly serviceVersion: string | undefined;
	/** Every attribute, its value as the OTLP value object's one populated field. */
	readonly attributes: Readonly<Record<string, unknown>>;
	/** The OTLP status code: `1` ok, `2` error, `0` or absent unset. */
	readonly statusCode: number;
	/** The OTLP span kind: `1` internal, `2` server, `3` client; `0` or absent unspecified. */
	readonly kind: number;
	readonly spanId: string;
	/** The parent's span id, or `undefined` for a root span. */
	readonly parentSpanId: string | undefined;
	/** When the span began and ended, nanoseconds since the epoch, as the exporter sent them. */
	readonly startNanos: bigint;
	readonly endNanos: bigint;
}

const readBody = (request: IncomingMessage): Promise<string> =>
	new Promise((resolve, reject) => {
		const chunks: Array<Buffer> = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		request.on("error", reject);
	});

const parseJson = (text: string): unknown => {
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
};

/** The URL of a loopback port nothing listens on: a collector that is down (connection refused). */
export const closedCollectorUrl = async (): Promise<string> => {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return `http://127.0.0.1:${port}`;
};

/** Starts a collector. Close it when the test is done. */
export const startCollector = async (): Promise<Collector> => {
	const requests: Array<CollectedRequest> = [];
	const server = createServer((request, response) => {
		readBody(request).then(
			(text) => {
				requests.push({ path: request.url ?? "", body: parseJson(text) });
				response.writeHead(200, { "content-type": "application/json" });
				response.end("{}");
			},
			// A stream error while reading the body is answered, not left as an unhandled rejection; nothing is recorded.
			() => {
				response.writeHead(400);
				response.end();
			},
		);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		requests,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
};

interface OtlpValue {
	readonly [field: string]: unknown;
}

interface OtlpAttribute {
	readonly key: string;
	readonly value?: OtlpValue;
}

interface OtlpTraces {
	readonly resourceSpans?: ReadonlyArray<{
		readonly resource?: { readonly attributes?: ReadonlyArray<OtlpAttribute> };
		readonly scopeSpans?: ReadonlyArray<{
			readonly spans?: ReadonlyArray<{
				readonly name: string;
				readonly spanId: string;
				readonly parentSpanId?: string;
				readonly kind?: number;
				readonly startTimeUnixNano: string;
				readonly endTimeUnixNano: string;
				readonly attributes?: ReadonlyArray<OtlpAttribute>;
				readonly status?: { readonly code?: number };
			}>;
		}>;
	}>;
}

const attributeValue = (value: OtlpValue | undefined): unknown =>
	value === undefined ? undefined : Object.values(value)[0];

/** The `resourceSpans` of every `/v1/traces` request, in arrival order. */
const resourceSpansOf = (requests: ReadonlyArray<CollectedRequest>) =>
	requests
		.filter((request) => request.path.endsWith("/v1/traces"))
		.flatMap((request) => (request.body as OtlpTraces).resourceSpans ?? []);

/** A string attribute of a span's resource, or `undefined` when it is absent or not a string. */
const resourceString = (resourceSpan: NonNullable<OtlpTraces["resourceSpans"]>[number], key: string) => {
	const value = resourceSpan.resource?.attributes?.find((attribute) => attribute.key === key)?.value?.stringValue;
	return typeof value === "string" ? value : undefined;
};

/** Every span in the `/v1/traces` requests, flattened, in arrival order. */
export const collectedSpans = (requests: ReadonlyArray<CollectedRequest>): ReadonlyArray<CollectedSpan> =>
	resourceSpansOf(requests).flatMap((resourceSpan) => {
		const serviceName = resourceString(resourceSpan, "service.name");
		const serviceVersion = resourceString(resourceSpan, "service.version");
		return (resourceSpan.scopeSpans ?? []).flatMap((scopeSpan) =>
			(scopeSpan.spans ?? []).map(
				(span): CollectedSpan => ({
					name: span.name,
					serviceName,
					serviceVersion,
					attributes: Object.fromEntries((span.attributes ?? []).map((a) => [a.key, attributeValue(a.value)])),
					statusCode: span.status?.code ?? 0,
					kind: span.kind ?? 0,
					spanId: span.spanId,
					parentSpanId: span.parentSpanId === undefined || span.parentSpanId === "" ? undefined : span.parentSpanId,
					startNanos: BigInt(span.startTimeUnixNano),
					endNanos: BigInt(span.endTimeUnixNano),
				}),
			),
		);
	});

/**
 * Every span in the `/v1/traces` requests as the exporter sent it, name and all, before the reduction `collectedSpans`
 * makes: a test that must see the whole span (events and links included) scans these.
 */
export const rawSpans = (requests: ReadonlyArray<CollectedRequest>): ReadonlyArray<{ readonly name: string }> =>
	resourceSpansOf(requests).flatMap((resourceSpan) =>
		(resourceSpan.scopeSpans ?? []).flatMap((scopeSpan) => scopeSpan.spans ?? []),
	);
