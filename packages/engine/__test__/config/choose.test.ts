import { assert, describe, it } from "@effect/vitest";
import { Option } from "effect";
import { chooseBundle } from "../../src/config/choose.js";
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
