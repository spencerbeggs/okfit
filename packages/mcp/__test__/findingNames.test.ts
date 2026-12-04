import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { cliValidateReport } from "./utils/engineReport.js";
import { copyFixtureProject } from "./utils/fixtureProject.js";
import { makeHarness } from "./utils/harness.js";
import { BEL, NBSP, RLO, TAG_A, ZWNJ } from "./utils/unsafeText.js";

const NOW = "2026-10-01T00:00:00Z";

/** A concept whose only finding is a body link to a file that is not there. */
const CONCEPT =
	"---\ntype: Metric\ntitle: Odd\ndescription: Has a broken link.\n---\n\n# Odd\n\nSee [gone](./no-such-file.md).\n";

interface Report {
	readonly diagnostics: ReadonlyArray<{ readonly file: string }>;
}

/** A project whose own bundle holds one concept per name in `names`, every one with a finding. */
const projectWith = (names: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const root = yield* copyFixtureProject("project");
		for (const name of names) {
			const file = `${root}/bundle/${name}`;
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, CONCEPT);
		}
		return root;
	});

/** The `file` of every finding `validate_bundle` and, as the control, `okfit validate --format json` report. */
const reportedFiles = (names: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const root = yield* projectWith(names);
		const harness = yield* makeHarness(root);
		yield* harness.initialize;
		const result = yield* harness.callTool("validate_bundle", { now: NOW });
		assert.notOk(result.isError, result.content[0]?.text);
		const served = (result.structuredContent as Report).diagnostics.map((d) => d.file);
		const cli = ((yield* cliValidateReport(root, { now: NOW })) as unknown as Report).diagnostics.map((d) => d.file);
		return { served, cli };
	}).pipe(Effect.scoped);

describe("a finding's file as validate_bundle reports it", () => {
	// A name with two spaces, one with a no-break space, and a Persian name whose word joins with a ZWNJ (U+200C).
	const FAITHFUL = ["notes/a  b.md", `notes/a${NBSP}b.md`, `notes/می${ZWNJ}خواهم.md`];

	it.effect(
		"is the name the engine reports, byte for byte, when it holds no break, control, bidi or TAG character",
		() =>
			Effect.gen(function* () {
				const { served, cli } = yield* reportedFiles(FAITHFUL);
				for (const name of FAITHFUL) assert.include(cli, name);
				for (const name of FAITHFUL) assert.include(served, name);
				assert.deepStrictEqual(served, cli);
			}),
	);

	it.effect("loses only its line breaks, controls, bidi and TAG characters, with nothing collapsed or trimmed", () =>
		Effect.gen(function* () {
			// U+202E and a line break, a TAG character (U+E0041), a control (U+0007) and, kept, a double space.
			const hostile = `notes/evil${RLO}\nname${TAG_A}${BEL}  x.md`;
			const { served, cli } = yield* reportedFiles([hostile]);
			assert.include(cli, hostile);
			assert.include(served, "notes/evilname  x.md");
			assert.notInclude(served, hostile);
		}),
	);
});
