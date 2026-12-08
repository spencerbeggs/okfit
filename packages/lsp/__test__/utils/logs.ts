import { plainLine } from "@okfit/engine";
import { Logger } from "effect";

/** A logger that records each log call as one string (its message parts joined), and the layer providing it. */
export const captureLogs = () => {
	const lines: Array<{ readonly level: string; readonly text: string }> = [];
	const logger = Logger.make<unknown, void>((options) => {
		lines.push({ level: options.logLevel, text: (options.message as ReadonlyArray<unknown>).map(String).join(" ") });
	});
	return { lines, layer: Logger.layer([logger]) };
};

/** What the scheduler logs when a revalidate chain dies of anything but an interrupt. */
export const CHAIN_FAILED = "revalidate chain failed";

/** The captured lines that report a dead revalidate chain (shortened); a test that scheduled a revalidate expects none. */
export const chainFailures = (lines: ReadonlyArray<{ readonly text: string }>): ReadonlyArray<string> =>
	lines.filter((line) => line.text.includes(CHAIN_FAILED)).map((line) => line.text.slice(0, 300));

/** Text from another repository that a log line must never carry: a line break, an escape, a bidi override, and a long run. */
export const HOSTILE = `first\nsecond${String.fromCharCode(27)}[31mred${String.fromCharCode(0x202e)}rtl${"x".repeat(3000)}`;

/** Whether `text` is already one plain line (the engine's `plainLine` changes nothing) of at most `max` characters. */
export const isPlainLine = (text: string, max: number): boolean => text.length <= max && plainLine(text) === text;
