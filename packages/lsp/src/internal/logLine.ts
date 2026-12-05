import { cappedLine, plainLine } from "@okfit/engine";
import { Effect } from "effect";

/** The longest log line the server writes: more than a path and a reason need, less than a whole config file. */
const LOG_LINE_CAP = 2000;

/**
 * A log message that may quote another repository's files (a config key, a bundle name, a refused path) as one plain
 * line: no escape, bidi or tag character, no line break, cut at {@link LOG_LINE_CAP}.
 *
 * @internal
 */
export const logLine = (message: string): string => cappedLine(plainLine(message), LOG_LINE_CAP);

/**
 * `Effect.logWarning` of {@link logLine}.
 *
 * @internal
 */
export const warn = (message: string): Effect.Effect<void> => Effect.logWarning(logLine(message));
