import { assert, describe, it } from "@effect/vitest";
import { CliExit } from "@effected/cli-kit";
import type { BundleEntry } from "@okfit/engine";
import { Console, Effect, Exit, MutableRef, Path } from "effect";
import { TestConsole } from "effect/testing";
import { perBundle } from "../../src/internal/per-bundle.js";
import { entryOf } from "../utils/entry.js";

/** No control character, bidi override or line break survives in `text`. */
const isClean = (text: string): boolean =>
	[...text].every((char) => {
		const code = char.codePointAt(0) ?? 0;
		return code > 0x1f && code !== 0x7f && code !== 0x202e;
	});

const set = { projectRoot: "/work", bundles: [] } as never;
const entry = (name: string, root = `/work/${name}`): BundleEntry => entryOf(root, "read-write", { name });

/** Runs `program` with a fresh exit cell and returns the printed lines and the recorded exit code. */
const observe = <E, R>(program: Effect.Effect<unknown, E, R | CliExit | Path.Path>) =>
	Effect.gen(function* () {
		const exit = yield* CliExit;
		yield* program;
		const logs = (yield* TestConsole.logLines).map(String);
		return { logs, code: MutableRef.get(exit.code) };
	});

const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	effect.pipe(Effect.provide(CliExit.layer), Effect.provide(Path.layer));

describe("perBundle", () => {
	it.effect("prints no heading for one entry", () =>
		provide(
			Effect.gen(function* () {
				const { logs, code } = yield* observe(
					perBundle({
						set,
						entries: [entry("a")],
						run: (e) => Effect.succeed(e.name),
						print: (_e, result) => Console.log(`result ${result}`),
						onFailure: () => Effect.succeed(1),
					}),
				);
				assert.deepStrictEqual(logs, ["result a"]);
				assert.strictEqual(code, 0);
			}),
		),
	);

	it.effect("prints a heading before each result when there are several entries, in order", () =>
		provide(
			Effect.gen(function* () {
				const { logs } = yield* observe(
					perBundle({
						set,
						entries: [entry("a"), entry("b")],
						run: (e) => Effect.succeed(e.name),
						print: (_e, result) => Console.log(`result ${result}`),
						onFailure: () => Effect.succeed(1),
					}),
				);
				assert.deepStrictEqual(logs, ["bundle a (a)", "result a", "bundle b (b)", "result b"]);
			}),
		),
	);

	it.effect("keeps going after a bundle fails: no heading on stdout for the failed one, onFailure is handed it", () =>
		provide(
			Effect.gen(function* () {
				const ran: Array<string> = [];
				const { logs, code } = yield* observe(
					perBundle({
						set,
						entries: [entry("a"), entry("b"), entry("c")],
						run: (e) => {
							ran.push(e.name);
							return e.name === "b" ? Effect.fail("boom") : Effect.succeed(e.name);
						},
						print: (_e, result) => Console.log(`result ${result}`),
						onFailure: (e, error, heading) => Console.log(`failed ${e.name}: ${error} [${heading}]`).pipe(Effect.as(3)),
					}),
				);
				assert.deepStrictEqual(ran, ["a", "b", "c"]);
				assert.deepStrictEqual(logs, [
					"bundle a (a)",
					"result a",
					"failed b: boom [bundle b (b)]",
					"bundle c (c)",
					"result c",
				]);
				assert.strictEqual(code, 3);
			}),
		),
	);

	it.effect("yields the highest code of several failures, whatever their order", () =>
		provide(
			Effect.gen(function* () {
				const codes = new Map([
					["a", 64],
					["b", 3],
					["c", 0],
				]);
				const { code } = yield* observe(
					perBundle({
						set,
						entries: [entry("a"), entry("b"), entry("c")],
						run: (e) => Effect.fail(e.name),
						print: () => Effect.void,
						onFailure: (_e, name) => Effect.succeed(codes.get(name) ?? 0),
					}),
				);
				assert.strictEqual(code, 64);
			}),
		),
	);

	it.effect("answers each bundle's outcome in order, failures included", () =>
		provide(
			Effect.gen(function* () {
				const outcomes = yield* perBundle({
					set,
					entries: [entry("a"), entry("b")],
					run: (e) => (e.name === "b" ? Effect.fail("boom") : Effect.succeed(e.name)),
					print: () => Effect.void,
					onFailure: () => Effect.succeed(1),
				});
				assert.deepStrictEqual(
					outcomes.map(({ entry: e, result }) => [
						e.name,
						result._tag,
						result._tag === "Success" ? result.success : result.failure,
					]),
					[
						["a", "Success", "a"],
						["b", "Failure", "boom"],
					],
				);
			}),
		),
	);

	it.effect("leaves the exit at 0 when every bundle succeeds", () =>
		provide(
			Effect.gen(function* () {
				const { code } = yield* observe(
					perBundle({
						set,
						entries: [entry("a"), entry("b")],
						run: () => Effect.succeed(1),
						print: () => Effect.void,
						onFailure: () => Effect.succeed(3),
					}),
				);
				assert.strictEqual(code, 0);
			}),
		),
	);

	it.effect("prints a hostile bundle name's heading on one clean line", () =>
		provide(
			Effect.gen(function* () {
				const hostile = `evil\u001b[31m${String.fromCodePoint(0x202e)}\nforged`;
				const { logs } = yield* observe(
					perBundle({
						set,
						entries: [entry(hostile, "/work/x"), entry("b")],
						run: () => Effect.succeed(1),
						print: () => Effect.void,
						onFailure: () => Effect.succeed(0),
					}),
				);
				const [heading] = logs;
				assert.isTrue(isClean(heading ?? ""));
				assert.include(heading ?? "", "forged");
			}),
		),
	);

	it.effect("does not catch a defect", () =>
		provide(
			Effect.gen(function* () {
				const exit = yield* Effect.exit(
					perBundle({
						set,
						entries: [entry("a")],
						run: () => Effect.die("defect"),
						print: () => Effect.void,
						onFailure: () => Effect.succeed(1),
					}),
				);
				assert.isTrue(exit._tag === "Failure");
			}),
		),
	);

	it.effect("writes the heading before print sees its bundle, and none for a failure", () =>
		provide(
			Effect.gen(function* () {
				const seen: Array<string> = [];
				const last = () => TestConsole.logLines.pipe(Effect.map((lines) => String(lines[lines.length - 1])));
				yield* perBundle({
					set,
					entries: [entry("a"), entry("b")],
					run: (e) => (e.name === "b" ? Effect.fail("boom") : Effect.succeed(e.name)),
					print: (e) =>
						Effect.flatMap(last(), (heading) => Effect.sync(() => void seen.push(`print ${e.name} after ${heading}`))),
					onFailure: (e, _error, heading) =>
						Effect.sync(() => void seen.push(`failure ${e.name} ${heading}`)).pipe(Effect.as(1)),
				});
				assert.deepStrictEqual(seen, ["print a after bundle a (a)", "failure b bundle b (b)"]);
				assert.deepStrictEqual((yield* TestConsole.logLines).map(String), ["bundle a (a)"]);
			}),
		),
	);

	it.effect("`grouped` names a lone bundle's result and hands onFailure no heading for one entry", () =>
		provide(
			Effect.gen(function* () {
				const { logs } = yield* observe(
					perBundle({
						set,
						entries: [entry("a")],
						grouped: true,
						run: () => Effect.succeed(1),
						print: () => Console.log("result"),
						onFailure: () => Effect.succeed(0),
					}),
				);
				assert.deepStrictEqual(logs, ["bundle a (a)", "result"]);
				const headings: Array<string | undefined> = [];
				yield* perBundle({
					set,
					entries: [entry("a")],
					run: () => Effect.fail("x"),
					print: () => Effect.void,
					onFailure: (_e, _x, heading) => Effect.sync(() => void headings.push(heading)).pipe(Effect.as(0)),
				});
				assert.deepStrictEqual(headings, [undefined]);
			}),
		),
	);

	it.effect("does not swallow an interrupt: later bundles do not run and onFailure is not called", () =>
		provide(
			Effect.gen(function* () {
				const ran: Array<string> = [];
				let failures = 0;
				const exit = yield* Effect.exit(
					perBundle({
						set,
						entries: [entry("a"), entry("b")],
						run: (e) => {
							ran.push(e.name);
							return Effect.interrupt;
						},
						print: () => Effect.void,
						onFailure: () => Effect.sync(() => ++failures),
					}),
				);
				assert.isTrue(Exit.hasInterrupts(exit));
				assert.deepStrictEqual(ran, ["a"]);
				assert.strictEqual(failures, 0);
			}),
		),
	);
});
