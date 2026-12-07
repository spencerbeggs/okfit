import { Logger } from "effect";

/**
 * The logger layer the server writes its lines through: `Logger.consolePretty`, which honours `LogToStderr` (the stdio
 * launcher provides it around the whole program), so no line reaches stdout, the language server wire.
 *
 * @remarks
 * `main.ts` provides it beneath every layer of the program. `telemetry.ts` provides the same value beneath the
 * exporter: the exporter is built on a runtime of its own, whose logger set starts as Effect's default one (the
 * default logger and the tracer logger), and the OTLP logger merges with whatever set it finds. Without this layer
 * beneath it, exporting logs would replace the server's logger with that default set, and the tracer logger would turn
 * every log line written inside a span into a span event.
 *
 * @internal
 */
export const serverLogger = Logger.layer([Logger.consolePretty()]);
