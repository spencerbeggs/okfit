import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { Hover, Location } from "../../src/protocol/types.js";
import { request } from "../utils/harness.js";
import type { SetHarness } from "../utils/setHarness.js";
import { makeSetHarness } from "../utils/setHarness.js";

/** Hover and definition across bundles, over the `mounted-set` fixture: `orders.md` (bundle `api`) references `infra`. */

const ORDERS = "mounts/notes/api/endpoints/orders.md";
const API_ROOT = "mounts/notes/api";
const UPTIME = "mounts/knowledge/infra/metrics/uptime.md";

/** The position of the first `needle` in the file's text, in LSP line and character terms. */
const positionOf = (text: string, needle: string, from = 0) => {
	const offset = text.indexOf(needle, from);
	const before = text.slice(0, offset);
	const lines = before.split("\n");
	return { line: lines.length - 1, character: (lines.at(-1) ?? "").length + 1 };
};

const loaded = (h: SetHarness, relativeRoot: string) =>
	h.nextNotification(
		(n) =>
			n.method === "okfit/bundleChanged" &&
			(n.params as { rootUri: string; reason: string }).rootUri === h.uriOf(relativeRoot) &&
			(n.params as { reason: string }).reason === "revalidated",
		"20 seconds",
	);

const textOf = (h: SetHarness, relative: string) =>
	Effect.promise(() => import("node:fs/promises").then((fs) => fs.readFile(`${h.root}/${relative}`, "utf8")));

/** The markdown of a hover answer, or the empty string. */
const hoverText = (hover: Hover | null): string => {
	const contents = hover?.contents;
	return typeof contents === "object" && contents !== null && "value" in contents ? String(contents.value) : "";
};

const hoverAt = (h: SetHarness, relative: string, position: { line: number; character: number }) =>
	request<Hover | null>(h.client, "textDocument/hover", { textDocument: { uri: h.uriOf(relative) }, position });

const definitionAt = (h: SetHarness, relative: string, position: { line: number; character: number }) =>
	request<Location | null>(h.client, "textDocument/definition", { textDocument: { uri: h.uriOf(relative) }, position });

describe("references into another bundle", () => {
	it.live(
		"hover on a reference value renders the target's bundle and title",
		() =>
			Effect.gen(function* () {
				const h = yield* makeSetHarness;
				yield* h.open(UPTIME);
				yield* h.open(ORDERS);
				yield* loaded(h, API_ROOT);
				const text = yield* textOf(h, ORDERS);
				const hover = yield* hoverAt(h, ORDERS, positionOf(text, "shared:metrics/uptime.md"));
				const value = hoverText(hover);
				assert.include(value, "bundle: infra");
				assert.include(value, "Uptime");
			}).pipe(Effect.scoped),
		30_000,
	);

	it.live(
		"definition on a body link with a reference lands in the target bundle's file",
		() =>
			Effect.gen(function* () {
				const h = yield* makeSetHarness;
				yield* h.open(UPTIME);
				yield* h.open(ORDERS);
				yield* loaded(h, API_ROOT);
				const text = yield* textOf(h, ORDERS);
				const location = yield* definitionAt(
					h,
					ORDERS,
					positionOf(text, "shared:metrics/uptime.md", text.indexOf("See ")),
				);
				assert.strictEqual(location?.uri, h.uriOf(UPTIME));
			}).pipe(Effect.scoped),
		30_000,
	);

	it.live(
		"hover on a reference into an unmounted bundle answers null",
		() =>
			Effect.gen(function* () {
				const h = yield* makeSetHarness;
				yield* h.open(ORDERS);
				yield* loaded(h, API_ROOT);
				const text = yield* textOf(h, ORDERS);
				assert.isNull(yield* hoverAt(h, ORDERS, positionOf(text, "phantom:decisions/gone.md")));
			}).pipe(Effect.scoped),
		30_000,
	);
});
