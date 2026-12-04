import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { copyMountedSetProject } from "./utils/fixtureProject.js";
import { makeHarness } from "./utils/harness.js";
import { RLO, TAG_A, UNSAFE, stringsOf } from "./utils/unsafeText.js";

// A mounted bundle's concept names and directory names are another repository's text. Every id and path an answer
// carries (summaries, links, neighbours, rows, roots) loses line breaks, controls, bidi and TAG characters; concept
// text itself (`raw`, `frontmatter`) is not rewritten.

const NOW = "2026-10-01T00:00:00Z";
const CHECKOUT = `notes${RLO}${TAG_A}`;
const STALE = `endpoints/h1${RLO}${TAG_A}\nx`;
const ODD = `endpoints/h2${RLO}`;

const concept = (title: string, staleAfter: string) =>
	`---\ntype: Endpoint\ntitle: ${title}\ndescription: Hostile name.\nstatus: draft\nstale_after: ${staleAfter}\n---\n\n# ${title}\n`;

const open = Effect.gen(function* () {
	const root = yield* copyMountedSetProject();
	// The checkout directory itself has a bidi override and a TAG character in its name (the project's config says so).
	renameSync(`${root}/mounts/notes`, `${root}/mounts/${CHECKOUT}`);
	const config = `${root}/.config/okfit.toml`;
	writeFileSync(config, readFileSync(config, "utf8").replace('path = "mounts/notes"', `path = "mounts/${CHECKOUT}"`));
	const api = `${root}/mounts/${CHECKOUT}/api/endpoints`;
	mkdirSync(api, { recursive: true });
	writeFileSync(`${root}/mounts/${CHECKOUT}/api/${STALE}.md`, concept("H1", "2020-01-01T00:00:00Z"));
	writeFileSync(`${root}/mounts/${CHECKOUT}/api/${ODD}.md`, concept("H2", "next tuesday"));
	appendFileSync(`${api}/orders.md`, `\nSee [odd](h2${RLO}.md).\n`);
	const harness = yield* makeHarness(root);
	yield* harness.initialize;
	return harness;
});

const SKIP = ["raw", "frontmatter"];

describe("ids and paths of a mounted bundle in the answers", () => {
	it.effect("carry no line break, control, bidi or TAG character in any tool", () =>
		Effect.gen(function* () {
			const harness = yield* open;
			const calls: ReadonlyArray<readonly [string, Record<string, unknown>, string]> = [
				["list_concepts", { bundle: "api" }, "endpoints/h1"],
				["get_concept", { bundle: "api", id: "endpoints/orders" }, "endpoints/h2"],
				["get_concept", { bundle: "api", id: ODD }, "endpoints/h2"],
				["concept_neighbors", { bundle: "api", id: "endpoints/orders" }, "endpoints/h2"],
				["stale_report", { bundle: "api", now: NOW }, "endpoints/h1"],
				["stale_report", { all: true, now: NOW }, CHECKOUT.slice(0, 5)],
				["validate_bundle", { bundle: "api", now: NOW }, CHECKOUT.slice(0, 5)],
				["validate_bundle", { all: true, now: NOW }, CHECKOUT.slice(0, 5)],
				["describe_vocabulary", { bundle: "api" }, CHECKOUT.slice(0, 5)],
				["list_bundles", {}, CHECKOUT.slice(0, 5)],
				["apply_migration_fixes", { bundle: "api", target: "0.3", dry_run: true }, CHECKOUT.slice(0, 5)],
			];
			for (const [tool, args, seen] of calls) {
				const result = yield* harness.callTool(tool, args);
				const label = `${tool} ${JSON.stringify(args)}`;
				assert.notOk(result.isError, `${label}: ${result.content[0]?.text}`);
				const strings = stringsOf(result.structuredContent, SKIP);
				// control: the answer names the hostile concept or directory, so the check below looked at it
				assert.isTrue(
					strings.some((text) => text.includes(seen)),
					`${label} never names ${seen}`,
				);
				for (const text of strings) assert.notMatch(text, UNSAFE, label);
			}
			const resource = yield* harness.readResource("okf://bundles");
			for (const text of stringsOf(JSON.parse(resource.contents[0]?.text ?? "null")))
				assert.notMatch(text, UNSAFE, "okf://bundles");
		}).pipe(Effect.scoped),
	);
});
