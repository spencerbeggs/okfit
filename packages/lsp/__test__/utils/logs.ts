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

/** Text from another repository that a log line must never carry: a line break, an escape, a bidi override, and a long run. */
export const HOSTILE = `first\nsecond${String.fromCharCode(27)}[31mred${String.fromCharCode(0x202e)}rtl${"x".repeat(3000)}`;

/** Whether `text` is already one plain line (the engine's `plainLine` changes nothing) of at most `max` characters. */
export const isPlainLine = (text: string, max: number): boolean => text.length <= max && plainLine(text) === text;
