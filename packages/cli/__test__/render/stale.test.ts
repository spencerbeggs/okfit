import { assert, describe, it } from "@effect/vitest";
import { CliLinks, Render } from "@effected/cli-kit";
import { Effect } from "effect";
import { humanStale, humanStaleDoc, staleSummary } from "../../src/render/stale.js";

const items = [
	{ id: "decisions/a", stale_after: "2026-01-01T00:00:00Z", days_past: 12 },
	{ id: "project", stale_after: "2026-02-01T00:00:00Z", days_past: 1 },
];

describe("humanStaleDoc", () => {
	it("plain render equals the line array joined", () => {
		assert.strictEqual(
			Render.plain(humanStaleDoc(items), Render.contextOf({ audience: "agent" })),
			humanStale(items).join("\n"),
		);
	});

	it("renders nothing for no stale concepts", () => {
		assert.strictEqual(Render.plain(humanStaleDoc([]), Render.contextOf({ audience: "agent" })), "");
	});

	// The kit's own link service resolves a `{ file, base }` target, as in production.
	it.effect("links each id to its concept file when a root is given, and only the id", () =>
		Effect.gen(function* () {
			const links = yield* CliLinks;
			const out = Render.ansi(
				humanStaleDoc(items, { root: "/repo/okf" }),
				Render.contextOf({ audience: "human", color: "basic", links }),
			);
			assert.include(out, "file:///repo/okf/decisions/a.md");
			assert.include(out, "file:///repo/okf/project.md");
		}).pipe(Effect.provide(CliLinks.layerTest("file"))),
	);
});

describe("humanStaleDoc at a finite width", () => {
	it("keeps each stale item on one physical line", () => {
		const out = Render.ansi(humanStaleDoc(items), Render.contextOf({ audience: "human", width: 20 }));
		assert.strictEqual(out.split("\n").length, items.length);
	});
});

describe("staleSummary", () => {
	it("appends the malformed count only when there is one", () => {
		assert.strictEqual(staleSummary(1, 6, "okf", 2), "1 stale concepts of 6 in okf, 2 malformed");
		assert.strictEqual(staleSummary(1, 6, "okf", 0), "1 stale concepts of 6 in okf");
		assert.strictEqual(staleSummary(1, 6, "okf"), "1 stale concepts of 6 in okf");
	});
});
