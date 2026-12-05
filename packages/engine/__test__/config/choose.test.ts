import { assert, describe, it } from "@effect/vitest";
import { Effect, Option, Path } from "effect";
import { bundleForPath, chooseBundle } from "../../src/config/choose.js";
import type { BundleEntry, BundleState } from "../../src/config/set.js";
import { entryOf, setOf } from "../utils/entry.js";

const bundle = (name: string, state: BundleState = "present"): BundleEntry =>
	entryOf(`/project/${name}`, "read-write", { name, state });

const own = bundle("own");
const infra = bundle("infra");
const api = bundle("api");

describe("chooseBundle: unnamed", () => {
	it("prefers the own bundle when asked", () => {
		const choice = chooseBundle(setOf([own, infra], "own"), Option.none(), { preferOwn: true });
		assert.strictEqual(choice._tag, "Chosen");
		if (choice._tag === "Chosen") assert.strictEqual(choice.entry.name, "own");
	});
	it("is ambiguous over own and another without preferOwn", () => {
		const choice = chooseBundle(setOf([own, infra], "own"), Option.none(), { preferOwn: false });
		assert.deepStrictEqual(choice, { _tag: "Ambiguous", present: ["own", "infra"] });
	});
	it("chooses the only present bundle when there is no own", () => {
		const choice = chooseBundle(setOf([infra]), Option.none(), { preferOwn: true });
		assert.strictEqual(choice._tag, "Chosen");
		if (choice._tag === "Chosen") assert.strictEqual(choice.entry.name, "infra");
	});
	it("is ambiguous over several present bundles and no own", () => {
		const choice = chooseBundle(setOf([infra, api]), Option.none(), { preferOwn: true });
		assert.deepStrictEqual(choice, { _tag: "Ambiguous", present: ["infra", "api"] });
	});
	it("is None when nothing is present", () => {
		const choice = chooseBundle(setOf([bundle("infra", "not-mounted")]), Option.none(), { preferOwn: true });
		assert.deepStrictEqual(choice, { _tag: "None", declared: ["infra"] });
	});
	it("is NotPresent for an own bundle that is declared but missing", () => {
		const missing = bundle("own", "not-mounted");
		const choice = chooseBundle(setOf([missing, infra], "own"), Option.none(), { preferOwn: true });
		assert.strictEqual(choice._tag, "NotPresent");
		if (choice._tag === "NotPresent") assert.strictEqual(choice.entry.name, "own");
	});
});

describe("chooseBundle: named", () => {
	for (const preferOwn of [true, false]) {
		it(`chooses a present bundle by exact name (preferOwn ${preferOwn})`, () => {
			const choice = chooseBundle(setOf([own, infra], "own"), Option.some("infra"), { preferOwn });
			assert.strictEqual(choice._tag, "Chosen");
			if (choice._tag === "Chosen") assert.strictEqual(choice.entry.name, "infra");
		});
		for (const wrong of ["Infra", "", " infra"]) {
			it(`does not match ${JSON.stringify(wrong)} (preferOwn ${preferOwn})`, () => {
				const choice = chooseBundle(setOf([own, infra], "own"), Option.some(wrong), { preferOwn });
				assert.deepStrictEqual(choice, { _tag: "Unknown", name: wrong, declared: ["own", "infra"] });
			});
		}
		it(`is NotPresent for a not-mounted bundle (preferOwn ${preferOwn})`, () => {
			const choice = chooseBundle(setOf([bundle("infra", "not-mounted")]), Option.some("infra"), { preferOwn });
			assert.strictEqual(choice._tag, "NotPresent");
		});
		it(`is NotPresent for an invalid bundle (preferOwn ${preferOwn})`, () => {
			const choice = chooseBundle(setOf([bundle("infra", "invalid")]), Option.some("infra"), { preferOwn });
			assert.strictEqual(choice._tag, "NotPresent");
			if (choice._tag === "NotPresent") assert.strictEqual(choice.entry.state, "invalid");
		});
	}
});

describe("bundleForPath", () => {
	const own = entryOf("/p/okf", "read-write", { name: "okf" });
	const infra = entryOf("/p/mounts/k/infra", "read", { name: "infra", realRoot: "/real/k/infra" });
	const broken = entryOf("/p/mounts/n/broken", "read-write", { name: "broken", state: "invalid" });
	const ghost = entryOf("/p/mounts/k/ghost", "read-write", { name: "ghost", state: "not-mounted" });

	it.effect("chooses the bundle whose root contains the path", () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const set = setOf([own], "okf");
			assert.deepStrictEqual(bundleForPath(set, "/p/okf/a.md", path), {
				_tag: "Chosen",
				entry: own,
				path: "/p/okf/a.md",
			});
			assert.strictEqual(bundleForPath(set, "/p/okf", path)._tag, "Chosen");
			assert.deepStrictEqual(bundleForPath(set, "/p/okf2/a.md", path), { _tag: "Outside", present: ["okf"] });
		}).pipe(Effect.provide(Path.layer)),
	);

	it.effect("matches the real root and respells the path onto the root", () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const choice = bundleForPath(setOf([own, infra], "okf"), "/real/k/infra/x.md", path);
			assert.deepStrictEqual(choice, { _tag: "Chosen", entry: infra, path: "/p/mounts/k/infra/x.md" });
		}).pipe(Effect.provide(Path.layer)),
	);

	it.effect("says NotPresent for an invalid bundle and Outside for a not-mounted one", () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const set = setOf([own, broken, ghost], "okf");
			assert.deepStrictEqual(bundleForPath(set, "/p/mounts/n/broken/x.md", path), {
				_tag: "NotPresent",
				entry: broken,
			});
			assert.deepStrictEqual(bundleForPath(set, "/p/mounts/k/ghost/x.md", path), { _tag: "Outside", present: ["okf"] });
		}).pipe(Effect.provide(Path.layer)),
	);

	it.effect("lists every present bundle in set order when outside all", () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const choice = bundleForPath(setOf([own, infra], "okf"), "/p/README.md", path);
			assert.deepStrictEqual(choice, { _tag: "Outside", present: ["okf", "infra"] });
		}).pipe(Effect.provide(Path.layer)),
	);
});
