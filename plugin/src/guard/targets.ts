import { posix, resolve } from "node:path";
import type { ShellWord } from "@effected/shell";
import { ShellCommand, ShellSyntax } from "@effected/shell";
import { Option } from "effect";
import type { GlobMatch } from "./path.js";

/** A path a shell command can be read as writing or deleting. */
export interface WriteTarget {
	readonly path: string; // as written; for a glob, its literal directory
	readonly cwd: string; // the directory it resolves against
	/** Set for a glob word: what it could match below `path` (see `globRootOf`). */
	readonly glob?: GlobMatch;
}

/**
 * What a write does to its target: `write` authors the whole file (`>`, `tee`, the `cp` destination), `edit` changes
 * part of an existing one (`>>`, `tee -a`, `sed -i`, either side of `mv`), and `other` creates or removes a path
 * without writing content into it (`rm`, `touch`, `ln`, `mkdir`).
 */
export type WriteKind = "write" | "edit" | "other";

/** A write target with the kind of write. */
export interface ClassifiedWriteTarget extends WriteTarget {
	readonly kind: WriteKind;
}

export interface WriteTargetOptions {
	/**
	 * Variables whose plain expansion (`$NAME`, `${NAME}`, either inside double quotes) is replaced by the given value.
	 * Every other expansion leaves its word unreadable, as before.
	 */
	readonly vars?: Readonly<Record<string, string>>;
	/** Read a glob word as what it could match (the guard), instead of as unreadable (the validate hook). */
	readonly globs?: boolean;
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

type Kinded = ReadonlyArray<readonly [WriteKind, string]>;

const as = (kind: WriteKind, values: ReadonlyArray<string>): Kinded => values.map((path) => [kind, path] as const);

/** Operands of a command that writes or deletes every one of them. */
const allOperands =
	(kind: WriteKind, spec: OptionSpec = {}) =>
	(args: ReadonlyArray<Arg>): Kinded =>
		as(kind, paths(parseArgs(args, spec).operands));

const targetDirectory = { short: "tS", long: ["--target-directory", "--suffix"] } as const;

/** The destination of `cp`, `ln` and `install`: `-t DIR`, else the last of two or more operands. */
const destinationOf = (parsed: ParsedArgs): ReadonlyArray<string> => {
	const directory = optionValue(parsed, "t", "--target-directory");
	if (directory.present) return paths([directory.value]);
	return parsed.operands.length >= 2 ? paths([parsed.operands[parsed.operands.length - 1]]) : [];
};

/** `cp` and `ln`. */
const destinationOnly = (kind: WriteKind, spec: OptionSpec) => (args: ReadonlyArray<Arg>) =>
	as(kind, destinationOf(parseArgs(args, spec)));

const readTee = (args: ReadonlyArray<Arg>): Kinded => {
	const parsed = parseArgs(args);
	return as(hasFlag(parsed, "a", "--append") ? "edit" : "write", paths(parsed.operands));
};

const readMove = (args: ReadonlyArray<Arg>): Kinded => {
	const parsed = parseArgs(args, targetDirectory);
	return as("edit", paths([optionValue(parsed, "t", "--target-directory").value, ...parsed.operands]));
};

const readInstall = (args: ReadonlyArray<Arg>): Kinded => {
	const parsed = parseArgs(args, {
		short: "mogtS",
		long: ["--mode", "--owner", "--group", "--target-directory", "--suffix", "--context"],
	});
	return hasFlag(parsed, "d", "--directory") ? as("other", paths(parsed.operands)) : as("write", destinationOf(parsed));
};

const readDd = (args: ReadonlyArray<Arg>): Kinded =>
	as("write", paths(args.map((arg) => (arg?.startsWith("of=") ? arg.slice(3) : undefined))));

const readSed = (args: ReadonlyArray<Arg>): Kinded => {
	// BSD sed takes the backup suffix as a separate argument: `-i ''`.
	const normalized = args.filter((arg, index) => !(arg === "" && args[index - 1] === "-i"));
	const parsed = parseArgs(normalized, { short: "efl", long: ["--expression", "--file", "--line-length"], stop: "i" });
	if (!hasFlag(parsed, "i", "--in-place") && !parsed.values.some(([name]) => name === "--in-place")) return [];
	const scriptGiven = parsed.values.some(([name]) => ["e", "f", "--expression", "--file"].includes(name));
	return as("edit", paths(scriptGiven ? parsed.operands : parsed.operands.slice(1)));
};

const readPerl = (args: ReadonlyArray<Arg>): Kinded => {
	const parsed = parseArgs(args, { short: "eE", stop: "iMmFI" });
	if (!hasFlag(parsed, "i")) return [];
	const scriptGiven = parsed.values.some(([name]) => name === "e" || name === "E");
	return as("edit", paths(scriptGiven ? parsed.operands : parsed.operands.slice(1)));
};

/** How each command's operands are read: its name (last path segment) to the paths it writes or deletes. */
const OPERAND_READERS: Readonly<Record<string, (args: ReadonlyArray<Arg>) => Kinded>> = {
	tee: readTee,
	cp: destinationOnly("write", targetDirectory),
	mv: readMove,
	install: readInstall,
	ln: destinationOnly("other", targetDirectory),
	touch: allOperands("other", { short: "dtr", long: ["--date", "--reference", "--time"] }),
	mkdir: allOperands("other", { short: "m", long: ["--mode", "--context"] }),
	truncate: allOperands("edit", { short: "sr", long: ["--size", "--reference", "--io-blocks"] }),
	rm: allOperands("other"),
	rmdir: allOperands("other"),
	unlink: allOperands("other"),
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
	return hasC && !isMarked(args[i]) ? args[i] : undefined;
};

/**
 * Redirections that name a file: `>`, `>>`, `>|`, `&>`, `&>>`, `<>`, and `>&` when its target is not a descriptor,
 * with the kind of write each one is.
 */
const WRITING_OPERATORS: ReadonlyMap<string, WriteKind> = new Map([
	[">", "write"],
	[">|", "write"],
	["&>", "write"],
	[">&", "write"],
	[">>", "edit"],
	["&>>", "edit"],
	["<>", "edit"],
]);

const literalOf = (word: ShellWord): Arg => Option.getOrUndefined(word.literal);

type Vars = Readonly<Record<string, string>>;

/** A variable part's value when it is a plain `$NAME` or `${NAME}` of a given variable. */
const plainVariable = (part: { readonly expression: string; readonly raw: string }, vars: Vars): Arg => {
	const name = part.expression;
	if (!Object.hasOwn(vars, name)) return undefined;
	return part.raw === `$${name}` || part.raw === `\${${name}}` ? vars[name] : undefined;
};

/**
 * A word's text: its literal, or, when it has none, its parts with every plain expansion of a given variable
 * replaced. `undefined` when any other part keeps it from being known.
 */
const textOf = (word: ShellWord, vars: Vars | undefined): Arg => {
	const literal = literalOf(word);
	if (literal !== undefined || vars === undefined) return literal;
	let text = "";
	for (const part of word.parts) {
		switch (part.kind) {
			case "bare":
			case "singleQuoted":
			case "ansiC":
				text += part.value;
				break;
			case "variable": {
				const value = plainVariable(part, vars);
				if (value === undefined) return undefined;
				text += value;
				break;
			}
			case "doubleQuoted": {
				// An escape (`\$NAME` is text) would make the raw-text search below land on the wrong spot: decline.
				if (part.raw.includes("\\")) return undefined;
				// The part's value keeps each expansion's raw text; replace them in order.
				let rest = part.value;
				let out = "";
				for (const expansion of part.expansions) {
					if (expansion.kind !== "variable") return undefined;
					const value = plainVariable(expansion, vars);
					const at = rest.indexOf(expansion.raw);
					if (value === undefined || at < 0) return undefined;
					out += rest.slice(0, at) + value;
					rest = rest.slice(at + expansion.raw.length);
				}
				text += out + rest;
				break;
			}
			default:
				return undefined;
		}
	}
	return text;
};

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
const commandWordOf = (words: ReadonlyArray<ShellWord>): ShellWord | undefined => {
	for (const word of words) {
		const text = literalOf(word);
		if (text === undefined || !(COMPOUND_OPEN.has(text) || COMPOUND_NEUTRAL.has(text) || text === "time")) return word;
	}
	return undefined;
};

/** Whether a segment runs behind `coproc`: the word sits among the keywords before its command word. */
const behindCoproc = (words: ReadonlyArray<ShellWord>): boolean => {
	for (const word of words) {
		const text = literalOf(word);
		if (text === "coproc") return true;
		if (text === undefined || !(COMPOUND_OPEN.has(text) || COMPOUND_NEUTRAL.has(text) || text === "time")) return false;
	}
	return false;
};

/**
 * Whether the text between two segments holds a `)` outside a comment: a group may have closed there.
 */
const gapClosesGroup = (
	source: string,
	from: number,
	to: number,
	comments: ReadonlyArray<{ readonly start: number; readonly end: number }>,
): boolean => {
	for (let at = from; at < to; at++) {
		if (source[at] !== ")") continue;
		if (!comments.some((comment) => comment.start <= at && at < comment.end)) return true;
	}
	return false;
};

interface Collector {
	readonly out: Array<ClassifiedWriteTarget>;
	readonly root: string;
	readonly vars: Vars | undefined;
	/** Set for the guard: a glob word is read as what it could match, instead of as unreadable. */
	readonly globs?: Array<{ readonly dir: string; readonly glob: GlobMatch }>;
}

/** Marks a word's text as a glob: the rest is its index in `Collector.globs`. Never valid in a real path. */
const GLOB_MARK = "\u0000glob:";

const escapeRegExp = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

/**
 * A glob word as its literal directory and its patterns, or `undefined` when a part is not a literal, a glob or a
 * brace (an expansion: the documented unreadable gap). Each `*`, `?` and `[…]` matches within one path component;
 * a brace becomes an alternation, and one that holds a `/`, a sequence or a nested brace matches anything below.
 */
const globOf = (word: ShellWord): { readonly dir: string; readonly glob: GlobMatch } | undefined => {
	const segments: Array<{ lit: string; re: string; isGlob: boolean }> = [{ lit: "", re: "", isGlob: false }];
	let open = false;
	const last = () => segments[segments.length - 1] as { lit: string; re: string; isGlob: boolean };
	const addText = (text: string) => {
		text.split("/").forEach((piece, i) => {
			if (i > 0) segments.push({ lit: "", re: "", isGlob: false });
			last().lit += piece;
			last().re += escapeRegExp(piece);
		});
	};
	for (const part of word.parts) {
		if (part.kind === "bare" || part.kind === "singleQuoted" || part.kind === "ansiC") addText(part.value);
		else if (part.kind === "doubleQuoted" && part.expansions.length === 0) addText(part.value);
		else if (part.kind === "glob" || part.kind === "brace") {
			const raw = part.raw;
			last().isGlob = true;
			if (part.kind === "glob" && !raw.includes("/")) {
				last().re +=
					raw === "*" ? "[^/]*" : raw === "?" ? "[^/]" : `[${/^\[[!^]/.test(raw) ? `^${raw.slice(2)}` : raw.slice(1)}`;
			} else {
				const inner = raw.slice(1, -1);
				if (part.kind === "glob" || /[/{}$]|\.\./.test(inner)) open = true;
				else last().re += `(?:${inner.split(",").map(escapeRegExp).join("|")})`;
			}
		} else return undefined;
	}
	const first = segments.findIndex((segment) => segment.isGlob);
	if (first < 0) return undefined;
	const dir = segments
		.slice(0, first)
		.map((segment) => segment.lit)
		.join("/");
	const absolute = dir === "" && first > 0;
	try {
		const glob: GlobMatch = open
			? "open"
			: segments
					.slice(first)
					.filter((segment) => segment.re !== "")
					.map((segment) => new RegExp(`^${segment.re}$`));
		return { dir: absolute ? "/" : dir === "" ? "." : dir, glob };
	} catch {
		return { dir: absolute ? "/" : dir === "" ? "." : dir, glob: "open" };
	}
};

/** A word's text, or for the guard a glob word's mark. */
const wordOf = (word: ShellWord, collector: Collector): Arg => {
	const text = textOf(word, collector.vars);
	if (text !== undefined || collector.globs === undefined) return text;
	const glob = globOf(word);
	if (glob === undefined) return undefined;
	collector.globs.push(glob);
	return `${GLOB_MARK}${collector.globs.length - 1}`;
};

const isMarked = (arg: Arg): boolean => arg?.startsWith(GLOB_MARK) === true;

const emit = (collector: Collector, kind: WriteKind, path: string | undefined, cwd: Cwd): void => {
	if (path === undefined || path === "") return;
	let target: { path: string; glob?: GlobMatch } = { path };
	if (isMarked(path)) {
		const found = collector.globs?.[Number(path.slice(GLOB_MARK.length))];
		if (found === undefined) return;
		target = { path: found.dir, glob: found.glob };
	}
	if (cwd === undefined) {
		if (!posix.isAbsolute(target.path)) return;
		collector.out.push({ ...target, cwd: collector.root, kind });
		return;
	}
	collector.out.push({ ...target, cwd, kind });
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
				gapClosesGroup(nested.script.source, previous.end, segment.start, nested.script.comments);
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

			// Only the unquoted words open and close the test: a quoted `"[["` is a command name, a quoted `"]]"` an operand.
			const opens = commandWordOf(segment.words)?.raw === "[[";
			const touchesTest = inTest || opens;
			if (opens) inTest = true;
			const closer = segment.words.find((word) => word.raw === "]]");
			if (closer !== undefined) inTest = false;
			// In a segment that touches the test, only a redirection after its closing `]]` is the command's own.
			const redirections = touchesTest
				? closer === undefined
					? []
					: segment.redirections.filter((redirection) => redirection.start >= closer.end)
				: segment.redirections;
			for (const redirection of redirections) {
				const kind = WRITING_OPERATORS.get(redirection.operator);
				if (kind === undefined || redirection.target.kind !== "word") continue;
				const target = wordOf(redirection.target, collector);
				if (redirection.operator === ">&" && target !== undefined && /^(\d+|-)$/.test(target)) continue;
				emit(collector, kind, target, current);
			}

			const command = ShellCommand.fromSegment(segment);
			const name = Option.getOrUndefined(command.name);
			const args = command.args.map((word) => wordOf(word, collector));
			const operator = Option.getOrUndefined(segment.operator);
			if (name !== undefined) {
				const base = baseName(name);
				if ((base === "cd" || base === "pushd") && args.some(isMarked)) {
					// A cd into a glob could land anywhere it matches: judge the glob itself, and the directory is unknown.
					for (const arg of args) if (isMarked(arg)) emit(collector, "other", arg, current);
					frames[frames.length - 1] = undefined;
					dirty[dirty.length - 1] = true;
				} else if (base === "cd" || base === "pushd") {
					// A `cd` in a pipeline, in the background or behind `coproc` runs in a subshell; on either side of `||` it may not have run.
					const subshell =
						["|", "|&", "&"].includes(operator ?? "") ||
						["|", "|&"].includes(previousOperator ?? "") ||
						behindCoproc(segment.words);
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
					if (reader !== undefined) for (const [kind, path] of reader(args)) emit(collector, kind, path, current);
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
	args.length > 0 && args.every((arg): arg is string => arg !== undefined && !isMarked(arg))
		? args.join(" ")
		: undefined;

/** The classified targets, or `undefined` when the command could not be read (diagnostics, a truncated walk). */
const readCommand = (
	command: string,
	cwd: string,
	options: WriteTargetOptions,
): ReadonlyArray<ClassifiedWriteTarget> | undefined => {
	try {
		const collector: Collector = {
			out: [],
			root: cwd,
			vars: options.vars,
			...(options.globs === true ? { globs: [] } : {}),
		};
		return collect(command, cwd, 0, collector) ? collector.out : undefined;
	} catch {
		return undefined;
	}
};

/**
 * The paths a shell command can be read as writing or deleting, each with the kind of write. Never throws; a
 * command that cannot be read contributes nothing.
 */
export const classifiedWriteTargets = (
	command: string,
	cwd: string,
	options: WriteTargetOptions = {},
): ReadonlyArray<ClassifiedWriteTarget> => {
	if (command.length > MAX_COMMAND_LENGTH) return [];
	return readCommand(command, cwd, options) ?? [];
};

/** Characters that end a word in the literal scan, outside quotes. */
const SCAN_BREAK = /[\s;&|()<>`]/;
/** Characters from which on a word is an expansion or a pattern the scan cannot judge. */
const SCAN_CUT = /[$*?[{~]/;

/**
 * The words of a command, read loosely: a quote pair groups (its quotes dropped, an unclosed one runs to the end), a
 * backslash keeps the next character, and anything else in `SCAN_BREAK` ends a word.
 */
const scanWords = (command: string): ReadonlyArray<string> => {
	const words: Array<string> = [];
	let word = "";
	let quote: string | undefined;
	for (let i = 0; i < command.length; i++) {
		const char = command[i] as string;
		if (quote !== undefined) {
			if (char === quote) quote = undefined;
			else if (char === "\\" && quote === '"' && i + 1 < command.length) word += command[++i];
			else word += char;
		} else if (char === "'" || char === '"') {
			quote = char;
		} else if (char === "\\" && i + 1 < command.length) {
			word += command[++i];
		} else if (SCAN_BREAK.test(char)) {
			if (word !== "") words.push(word);
			word = "";
		} else {
			word += char;
		}
	}
	if (word !== "") words.push(word);
	return words;
};

/** How many (word, directory) pairs the fallback scan judges before it gives up and the guard denies. */
export const MAX_SCAN_PAIRS = 2000;

/**
 * Every literal word of a command the parser could not read, as a target: backslash-newline pairs joined first (as
 * bash does), the text after an `=` taken too (`of=`, `--target-directory=`), each cut where an expansion or glob
 * starts. Each word resolves against `cwd` and against every directory a `cd` or `pushd` word names, so a path in a
 * read-only root is still judged; the targets are deduplicated by resolved path. Over-reporting is the point: a
 * false deny is acceptable, a missed write is not. `undefined` past `MAX_SCAN_PAIRS` pairs, when the command is too
 * big to check within the hook's timeout.
 */
const literalScan = (command: string, cwd: string): ReadonlyArray<WriteTarget> | undefined => {
	const tokens = scanWords(command.replace(/\\\r?\n/g, ""));
	const words = new Set<string>();
	for (const token of tokens) {
		for (const piece of [token, token.slice(token.lastIndexOf("=") + 1)]) {
			const cut = piece.search(SCAN_CUT);
			const text = cut < 0 ? piece : piece.slice(0, cut);
			if (text !== "") words.add(text);
		}
	}
	const dirs = new Set<string>([cwd]);
	tokens.forEach((token, i) => {
		const next = tokens[i + 1];
		if ((token === "cd" || token === "pushd") && next !== undefined && !SCAN_CUT.test(next)) {
			dirs.add(posix.isAbsolute(next) ? resolve(next) : resolve(cwd, next));
		}
	});
	// A word holding a glob also counts as everything below the directory before its glob: "open".
	const globDirs = new Set<string>();
	for (const token of tokens) {
		const at = token.search(/[*?[{]/);
		if (at >= 0) globDirs.add(token.slice(0, token.lastIndexOf("/", at) + 1) || ".");
	}
	const relative = [...words, ...globDirs].filter((word) => !posix.isAbsolute(word)).length;
	if (words.size + globDirs.size - relative + relative * dirs.size > MAX_SCAN_PAIRS) return undefined;
	const seen = new Set<string>();
	const out: Array<WriteTarget> = [];
	for (const path of words) {
		for (const dir of posix.isAbsolute(path) ? [cwd] : dirs) {
			const at = resolve(dir, path);
			if (seen.has(at)) continue;
			seen.add(at);
			out.push({ path, cwd: dir });
		}
	}
	for (const path of globDirs) {
		for (const dir of posix.isAbsolute(path) ? [cwd] : dirs) out.push({ path, cwd: dir, glob: "open" });
	}
	return out;
};

/**
 * What the access guard reads from a shell command: its targets, and whether they are all of them. `complete` is
 * false only when the parser could not read the command and the fallback scan was over its budget; the guard then
 * denies, since it could not check the command in time.
 */
export const guardTargets = (
	command: string,
	cwd: string,
): { readonly targets: ReadonlyArray<WriteTarget>; readonly complete: boolean } => {
	// A command too long to parse cannot be checked: the guard denies it.
	if (command.length > MAX_COMMAND_LENGTH) return { targets: [], complete: false };
	const read = readCommand(command, cwd, { globs: true });
	if (read !== undefined) return { targets: read.map(({ kind: _kind, ...target }) => target), complete: true };
	const scanned = literalScan(command, cwd);
	return scanned === undefined ? { targets: [], complete: false } : { targets: scanned, complete: true };
};

/**
 * The paths a shell command can be read as writing or deleting, for the access guard. Never throws. A command the
 * parser cannot read (diagnostics: `@effected/shell` 0.3.3 rejects some valid multi-line groups) falls back to
 * every literal word it holds, so an unreadable command that names a read-only path is denied, not passed.
 */
export const writeTargets = (command: string, cwd: string): ReadonlyArray<WriteTarget> =>
	guardTargets(command, cwd).targets;
