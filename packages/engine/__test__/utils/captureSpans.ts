import type { Context, Exit } from "effect";
import { Tracer } from "effect";

/** One span a program ended: its name, whether the tracer's level sampled it, and its attributes as they stood at the end. */
export interface EndedSpan {
	readonly name: string;
	readonly sampled: boolean;
	readonly attributes: ReadonlyMap<string, unknown>;
}

/**
 * A tracer that records every span a program ends, for a test that asserts on the spans a program emits.
 *
 * @remarks
 * Provide `tracer` to the program under test (`Effect.provideService(Tracer.Tracer, tracer)`) and read `ended` after
 * it finishes: one entry per span that ended, in end order, so a child comes before its parent. A span nothing ended
 * (a fiber still running) is not in `ended`. Nothing is exported while the tracer is installed.
 */
export const captureSpans = (): { readonly tracer: Tracer.Tracer; readonly ended: Array<EndedSpan> } => {
	const ended: Array<EndedSpan> = [];
	let nextId = 0;
	const tracer = Tracer.make({
		span: (options) => {
			const attributes = new Map<string, unknown>();
			const links = [...options.links];
			let status: Tracer.SpanStatus = { _tag: "Started", startTime: options.startTime };
			const spanId = `span-${nextId++}`;
			const span: Tracer.Span = {
				_tag: "Span",
				name: options.name,
				spanId,
				traceId: "trace-0",
				parent: options.parent,
				annotations: options.annotations as Context.Context<never>,
				get status() {
					return status;
				},
				attributes,
				links,
				sampled: options.sampled,
				kind: options.kind,
				end: (endTime: bigint, exit: Exit.Exit<unknown, unknown>) => {
					status = { _tag: "Ended", startTime: options.startTime, endTime, exit };
					ended.push({ name: options.name, sampled: options.sampled, attributes });
				},
				attribute: (key: string, value: unknown) => {
					attributes.set(key, value);
				},
				event: () => undefined,
				addLinks: (more) => {
					links.push(...more);
				},
			};
			return span;
		},
	});
	return { tracer, ended };
};

/** The ended spans named `name`, in end order. */
export const endedNamed = (ended: ReadonlyArray<EndedSpan>, name: string): ReadonlyArray<EndedSpan> =>
	ended.filter((span) => span.name === name);
