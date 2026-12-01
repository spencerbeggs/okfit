import { posix, resolve } from "node:path";
import type { ShellWord } from "@effected/shell";
import { ShellCommand, ShellSyntax } from "@effected/shell";
import { Option } from "effect";

/** A path a shell command can be read as writing or deleting. */
export interface WriteTarget {
	readonly path: string; // as written
	readonly cwd: string; // the directory it resolves against
}

/** A command longer than this is not parsed. */
export const MAX_COMMAND_LENGTH = 262144;

/** How many nested command strings (`bash -c`, `eval`) are followed. */
const MAX_NESTING = 8;

type Arg = string | undefined;

/**
 * A working directory: a path, or `undefined` when a `cd` made it unknowable. An unknown directory still lets an
 * absolute path through, and drops every relative one.
 */
type Cwd = string | undefined;

interface OptionSpec {
	/** Short option letters that take a value (the rest of the cluster, else the next argument). */
	readonly short?: string;
	/** Long options that take a value as the next argument (`--name=value` always carries its own). */
	readonly long?: ReadonlyArray<string>;
	/** Short letters whose rest-of-cluster is an attached value, so the cluster ends there. */
	readonly stop?: string;
}

interface ParsedArgs {
	readonly operands: ReadonlyArray<Arg>;
	/** Every option seen, short letters and long names with their dashes. */
	readonly flags: ReadonlyArray<string>;
	readonly values: ReadonlyArray<readonly [string, Arg]>;
}

/** Splits arguments into options and operands. A word with no literal is an operand placeholder. */
const parseArgs = (args: ReadonlyArray<Arg>, spec: OptionSpec = {}): ParsedArgs => {
	const short = spec.short ?? "";
	const stop = spec.stop ?? "";
	const long = spec.long ?? [];
	const operands: Array<Arg> = [];
	const flags: Array<string> = [];
	const values: Array<readonly [string, Arg]> = [];
	let endOfOptions = false;
	let i = 0;
	while (i < args.length) {
		const arg = args[i++];
		if (endOfOptions || arg === undefined || arg === "-" || !arg.startsWith("-")) {
			operands.push(arg);
			continue;
		}
		if (arg === "--") {
			endOfOptions = true;
			continue;
		}
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			if (eq >= 0) {
				values.push([arg.slice(0, eq), arg.slice(eq + 1)]);
			} else if (long.includes(arg)) {
				values.push([arg, args[i++]]);
			} else {
				flags.push(arg);
			}
			continue;
		}
		for (let j = 1; j < arg.length; j++) {
			const letter = arg[j] as string;
			const rest = arg.slice(j + 1);
			if (short.includes(letter)) {
				values.push([letter, rest === "" ? args[i++] : rest]);
				break;
			}
			flags.push(letter);
			if (stop.includes(letter)) break;
		}
	}
	return { operands, flags, values };
};

const optionValue = (
	parsed: ParsedArgs,
	...names: ReadonlyArray<string>
): { readonly present: boolean; readonly value: Arg } => {
	const found = parsed.values.find(([name]) => names.includes(name));
	return { present: found !== undefined, value: found?.[1] };
};

const hasFlag = (parsed: ParsedArgs, ...names: ReadonlyArray<string>): boolean =>
	parsed.flags.some((flag) => names.includes(flag));

const paths = (values: ReadonlyArray<Arg>): ReadonlyArray<string> =>
	values.filter((value): value is string => value !== undefined && value !== "");

/** Operands of a command that writes or deletes every one of them. */
const allOperands =
	(spec: OptionSpec = {}) =>
	(args: ReadonlyArray<Arg>): ReadonlyArray<string> =>
		paths(parseArgs(args, spec).operands);

const targetDirectory = { short: "tS", long: ["--target-directory", "--suffix"] } as const;

/** The destination of `cp`, `ln` and `install`: `-t DIR`, else the last of two or more operands. */
const destinationOf = (parsed: ParsedArgs): ReadonlyArray<string> => {
	const directory = optionValue(parsed, "t", "--target-directory");
	if (directory.present) return paths([directory.value]);
	return parsed.operands.length >= 2 ? paths([parsed.operands[parsed.operands.length - 1]]) : [];
};

/** `cp` and `ln`. */
const destinationOnly = (spec: OptionSpec) => (args: ReadonlyArray<Arg>) => destinationOf(parseArgs(args, spec));

const readMove = (args: ReadonlyArray<Arg>): ReadonlyArray<string> => {
	const parsed = parseArgs(args, targetDirectory);
	return paths([optionValue(parsed, "t", "--target-directory").value, ...parsed.operands]);
};

const readInstall = (args: ReadonlyArray<Arg>): ReadonlyArray<string> => {
	const parsed = parseArgs(args, {
		short: "mogtS",
		long: ["--mode", "--owner", "--group", "--target-directory", "--suffix", "--context"],
	});
	return hasFlag(parsed, "d", "--directory") ? paths(parsed.operands) : destinationOf(parsed);
};

const readDd = (args: ReadonlyArray<Arg>): ReadonlyArray<string> =>
	paths(args.map((arg) => (arg?.startsWith("of=") ? arg.slice(3) : undefined)));

const readSed = (args: ReadonlyArray<Arg>): ReadonlyArray<string> => {
	// BSD sed takes the backup suffix as a separate argument: `-i ''`.
	const normalized = args.filter((arg, index) => !(arg === "" && args[index - 1] === "-i"));
	const parsed = parseArgs(normalized, { short: "efl", long: ["--expression", "--file", "--line-length"], stop: "i" });
	if (!hasFlag(parsed, "i", "--in-place") && !parsed.values.some(([name]) => name === "--in-place")) return [];
	const scriptGiven = parsed.values.some(([name]) => ["e", "f", "--expression", "--file"].includes(name));
	return paths(scriptGiven ? parsed.operands : parsed.operands.slice(1));
};

const readPerl = (args: ReadonlyArray<Arg>): ReadonlyArray<string> => {
	const parsed = parseArgs(args, { short: "eE", stop: "iMmFI" });
	if (!hasFlag(parsed, "i")) return [];
	const scriptGiven = parsed.values.some(([name]) => name === "e" || name === "E");
	return paths(scriptGiven ? parsed.operands : parsed.operands.slice(1));
};

/** How each command's operands are read: its name (last path segment) to the paths it writes or deletes. */
const OPERAND_READERS: Readonly<Record<string, (args: ReadonlyArray<Arg>) => ReadonlyArray<string>>> = {
	tee: allOperands(),
	cp: destinationOnly(targetDirectory),
	mv: readMove,
	install: readInstall,
	ln: destinationOnly(targetDirectory),
	touch: allOperands({ short: "dtr", long: ["--date", "--reference", "--time"] }),
	mkdir: allOperands({ short: "m", long: ["--mode", "--context"] }),
	truncate: allOperands({ short: "sr", long: ["--size", "--reference", "--io-blocks"] }),
	rm: allOperands(),
	rmdir: allOperands(),
	unlink: allOperands(),
	dd: readDd,
	sed: readSed,
	perl: readPerl,
};

const SHELLS: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

/** The command string of `bash -c '…'`, when the shell is invoked that way and the string is a plain literal. */
const shellCommandString = (args: ReadonlyArray<Arg>): string | undefined => {
	let hasC = false;
	let i = 0;
	while (i < args.length) {
		const arg = args[i];
		if (arg === undefined) return undefined;
		if (arg === "--") {
			i++;
			break;
		}
		if (arg.startsWith("--")) {
			i += arg === "--rcfile" || arg === "--init-file" ? 2 : 1;
			continue;
		}
		if ((arg.startsWith("-") || arg.startsWith("+")) && arg.length > 1) {
			if (arg.startsWith("-") && arg.includes("c")) hasC = true;
			i += arg.endsWith("o") || arg.endsWith("O") ? 2 : 1;
			continue;
		}
		break;
	}
	return hasC ? args[i] : undefined;
};

/** Redirections that name a file: `>`, `>>`, `>|`, `&>`, `&>>`, `<>`, and `>&` when its target is not a descriptor. */
const WRITING_OPERATORS: ReadonlySet<string> = new Set([">", ">>", ">|", "&>", "&>>", "<>", ">&"]);

const literalOf = (word: ShellWord): Arg => Option.getOrUndefined(word.literal);

const baseName = (name: string): string => name.slice(name.lastIndexOf("/") + 1);

/** The directory after `cd`, `undefined` when it cannot be known. */
const cdTarget = (current: Cwd, args: ReadonlyArray<Arg>): Cwd => {
	const operands = parseArgs(args).operands;
	const dir = operands[0];
	if (dir === undefined || dir === "" || dir === "-" || dir.startsWith("~") || operands.length > 1) return undefined;
	if (posix.isAbsolute(dir)) return resolve(dir);
	return current === undefined ? undefined : resolve(current, dir);
};

/** Words that open a compound command by being its first word on the line. */
const COMPOUND_OPEN: ReadonlySet<string> = new Set(["if", "while", "until", "{"]);
const COMPOUND_CLOSE: ReadonlySet<string> = new Set(["fi", "done", "esac", "}"]);
/** Words that neither open nor close one and may precede the command. */
const COMPOUND_NEUTRAL: ReadonlySet<string> = new Set(["then", "elif", "else", "do", "!", "coproc"]);
/** Words that open a compound command and take the rest of the segment as their own header. */
const COMPOUND_HEAD: ReadonlySet<string> = new Set(["for", "case", "select", "function"]);

/** How a segment's leading shell keywords move the compound-command nesting. */
const nestingAfter = (words: ReadonlyArray<ShellWord>, nesting: number): number => {
	let level = nesting;
	for (const word of words) {
		const text = literalOf(word);
		if (text === undefined) break;
		if (COMPOUND_OPEN.has(text)) level++;
		else if (COMPOUND_CLOSE.has(text)) level = Math.max(0, level - 1);
		else if (COMPOUND_NEUTRAL.has(text)) continue;
		else if (COMPOUND_HEAD.has(text)) return level + 1;
		else break;
	}
	return level;
};

/** The first word of a segment that is not a keyword leading it, or `undefined`. */
const commandWord = (words: ReadonlyArray<ShellWord>): Arg => {
	for (const word of words) {
		const text = literalOf(word);
		if (text === undefined || !(COMPOUND_OPEN.has(text) || COMPOUND_NEUTRAL.has(text) || text === "time")) return text;
	}
	return undefined;
};

/** Whether the text between two segments holds a `)`: a group may have closed there. */
const gapClosesGroup = (source: string, from: number, to: number): boolean => source.slice(from, to).includes(")");

interface Collector {
	readonly out: Array<WriteTarget>;
	readonly root: string;
}

const emit = (collector: Collector, path: string | undefined, cwd: Cwd): void => {
	if (path === undefined || path === "") return;
	if (cwd === undefined) {
		if (!posix.isAbsolute(path)) return;
		collector.out.push({ path, cwd: collector.root });
		return;
	}
	collector.out.push({ path, cwd });
};

/**
 * Collects the targets of one script and its nested scripts. Returns `false` when any part of the walk cannot be
 * trusted (diagnostics, a truncated walk), so the caller drops everything.
 */
const collect = (source: string, cwd: Cwd, depth: number, collector: Collector): boolean => {
	const script = ShellSyntax.parse(source);
	const walk = script.allCommands();
	if (walk.truncated) return false;

	// A `case` pattern's `)` skews `groupDepth` in the script that holds it and in every script around it, so a `case`
	// anywhere in the walk makes the directory unknown throughout each script that has a group.
	// Detected by any word that is exactly `case`, wherever it sits (`time case …` and `! case …` hide it from a
	// command-position test). It also matches `echo case`, which only under-reports.
	const walkHasCase = walk.scripts.some((nested) =>
		nested.script.segments.some((segment) => segment.words.some((word) => literalOf(word) === "case")),
	);

	/** The working directory in effect at each segment, per script of the walk. */
	const cwdAt: Array<ReadonlyArray<Cwd>> = [];

	for (const nested of walk.scripts) {
		const index = cwdAt.length;
		if (nested.script.diagnostics.length > 0) return false;

		let start: Cwd = cwd;
		if (index > 0) {
			const parent = Option.getOrUndefined(nested.parent);
			const sub = Option.getOrUndefined(nested.substitution);
			const parentScript = parent === undefined ? undefined : walk.scripts[parent];
			const parentCwd = parent === undefined ? undefined : cwdAt[parent];
			if (parentScript === undefined || parentCwd === undefined || sub === undefined) return false;
			// The segment whose span holds the substitution: the last one starting at or before it.
			let at = -1;
			parentScript.script.segments.forEach((segment, i) => {
				if (segment.start <= sub.start) at = i;
			});
			start = at < 0 ? cwd : parentCwd[at];
		}

		// One frame per open `(`, indexed by depth. A frame is `dirty` once a `cd` changed it.
		const frames: Array<Cwd> = [start];
		const dirty: Array<boolean> = [false];
		const here: Array<Cwd> = [];
		const hasGroups = nested.script.segments.some((segment) => segment.groupDepth > 0);
		let nesting = 0;
		// Once a `cd` runs inside a compound command, or `case` patterns may have skewed `groupDepth`, the directory
		// is unknown for the rest of the script.
		let poisoned = walkHasCase && hasGroups;
		let previous: (typeof nested.script.segments)[number] | undefined;
		let previousOperator: string | undefined;
		// True between a `[[` in command position and its `]]`. The parser reads a `>` inside the test as a redirection,
		// so a segment that touches the test contributes no redirection targets (a real `[[ x ]] > f` is under-reported).
		let inTest = false;

		for (const segment of nested.script.segments) {
			const depthNow = segment.groupDepth;
			// `groupDepth` cannot tell `(cd a); (rm x)` from `(cd a; rm x)`: a `)` between two segments of a changed
			// frame, at the same or a deeper level, leaves the new group's directory unknown.
			const before = previous?.groupDepth ?? 0;
			const ambiguous =
				previous !== undefined &&
				before > 0 &&
				depthNow >= before &&
				dirty[before] === true &&
				gapClosesGroup(nested.script.source, previous.end, segment.start);
			while (frames.length > depthNow + 1) {
				frames.pop();
				dirty.pop();
			}
			while (frames.length < depthNow + 1) {
				frames.push(frames[frames.length - 1]);
				dirty.push(false);
			}
			if (ambiguous) for (let level = before; level <= depthNow; level++) frames[level] = undefined;

			nesting = nestingAfter(segment.words, nesting);
			if (poisoned) frames.fill(undefined);

			const current = frames[frames.length - 1];
			here.push(current);

			const opens = commandWord(segment.words) === "[[";
			const touchesTest = inTest || opens;
			if (opens) inTest = true;
			if (segment.words.some((word) => literalOf(word) === "]]")) inTest = false;
			for (const redirection of touchesTest ? [] : segment.redirections) {
				if (!WRITING_OPERATORS.has(redirection.operator) || redirection.target.kind !== "word") continue;
				const target = literalOf(redirection.target);
				if (redirection.operator === ">&" && target !== undefined && /^(\d+|-)$/.test(target)) continue;
				emit(collector, target, current);
			}

			const command = ShellCommand.fromSegment(segment);
			const name = Option.getOrUndefined(command.name);
			const args = command.args.map(literalOf);
			const operator = Option.getOrUndefined(segment.operator);
			if (name !== undefined) {
				const base = baseName(name);
				if (base === "cd" || base === "pushd") {
					// A `cd` in a pipeline, in the background or behind `coproc` runs in a subshell; on either side of `||` it may not have run.
					const subshell =
						["|", "|&", "&"].includes(operator ?? "") ||
						["|", "|&"].includes(previousOperator ?? "") ||
						segment.words.some((word) => literalOf(word) === "coproc");
					if (!subshell && command.wrappers.length === 0) {
						if (nesting > 0) {
							poisoned = true;
							frames.fill(undefined);
						} else {
							frames[frames.length - 1] =
								operator === "||" || previousOperator === "||" ? undefined : cdTarget(current, args);
						}
						dirty[dirty.length - 1] = true;
					}
				} else if (base === "popd") {
					frames[frames.length - 1] = undefined;
					dirty[dirty.length - 1] = true;
				} else if (SHELLS.has(base) || base === "eval") {
					const text = base === "eval" ? evalString(args) : shellCommandString(args);
					if (text !== undefined && depth < MAX_NESTING && !collect(text, current, depth + 1, collector)) return false;
				} else {
					const reader = OPERAND_READERS[base];
					if (reader !== undefined) for (const path of reader(args)) emit(collector, path, current);
				}
			}
			previous = segment;
			previousOperator = operator;
		}
		cwdAt.push(here);
	}
	return true;
};

/** `eval`'s words joined by spaces, when every one is a plain literal. */
const evalString = (args: ReadonlyArray<Arg>): string | undefined =>
	args.length > 0 && args.every((arg): arg is string => arg !== undefined) ? args.join(" ") : undefined;

/** The paths a shell command can be read as writing or deleting. Never throws; unreadable parts contribute nothing. */
export const writeTargets = (command: string, cwd: string): ReadonlyArray<WriteTarget> => {
	if (command.length > MAX_COMMAND_LENGTH) return [];
	try {
		const collector: Collector = { out: [], root: cwd };
		return collect(command, cwd, 0, collector) ? collector.out : [];
	} catch {
		return [];
	}
};
