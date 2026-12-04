/**
 * @module-tag int
 */

import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { withDir } from "../utils/git.js";
import { setAt, writeTree } from "../utils/set.js";

const consumer = '[checkouts.kit]\nrepo = "o/kit"\npath = "kit"\nbundles = ["kb"]\n';

describe("resolveBundleSet: a checkout's [contribute]", () => {
	it.effect("a checkout whose root okfit.toml has [contribute] exposes it on CheckoutEntry.contribute", () =>
		withDir("okfit-contribute-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": consumer,
					"kit/okfit.toml": '[contribute]\nflow = "pull-request"\nbranch = "okf/{topic}"\nsigned = true\n',
					"kit/kb/okfit.toml": '[bundle]\npath = "."\n',
				});
				const set = yield* setAt(dir);
				assert.deepStrictEqual(
					set.checkouts[0]?.contribute,
					Option.some({ flow: "pull-request", branch: "okf/{topic}", signed: true }),
				);
			}),
		),
	);

	it.effect("a root config without [contribute] has Option.none()", () =>
		withDir("okfit-contribute-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": consumer,
					"kit/okfit.toml": '[bundle_set]\ndiscover = ["*/okfit.toml"]\n',
					"kit/kb/okfit.toml": '[bundle]\npath = "."\n',
				});
				assert.isTrue(Option.isNone((yield* setAt(dir)).checkouts[0]?.contribute ?? Option.some({})));
			}),
		),
	);

	it.effect("a checkout with no root config has Option.none()", () =>
		withDir("okfit-contribute-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, { "okfit.toml": consumer, "kit/kb/okfit.toml": '[bundle]\npath = "."\n' });
				const checkout = (yield* setAt(dir)).checkouts[0];
				assert.strictEqual(checkout?.state, "present");
				assert.isTrue(Option.isNone(checkout?.contribute ?? Option.some({})));
			}),
		),
	);

	it.effect("a malformed root config has Option.none()", () =>
		withDir("okfit-contribute-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": consumer,
					"kit/okfit.toml": '[contribute]\nflow = "push"\n[bundle_set\n',
					"kit/kb/okfit.toml": '[bundle]\npath = "."\n',
				});
				const set = yield* setAt(dir);
				assert.strictEqual(set.issues[0]?.code, "bundle-config-invalid");
				assert.isTrue(Option.isNone(set.checkouts[0]?.contribute ?? Option.some({})));
			}),
		),
	);

	it.effect("a root config that is a link leaving the checkout is not read: Option.none()", () =>
		withDir("okfit-contribute-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": consumer,
					"outside.toml": '[contribute]\nflow = "push"\n',
					"kit/kb/okfit.toml": '[bundle]\npath = "."\n',
				});
				yield* Effect.promise(() => symlink("../outside.toml", join(dir, "kit", "okfit.toml")));
				const set = yield* setAt(dir);
				assert.strictEqual(set.issues[0]?.code, "bundle-config-invalid");
				assert.isTrue(Option.isNone(set.checkouts[0]?.contribute ?? Option.some({})));
			}),
		),
	);

	it.effect("a checkout whose path leaves through a link is invalid and has Option.none()", () =>
		withDir("okfit-contribute-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": `${consumer}[checkouts.inner]\nrepo = "o/inner"\npath = "kit/inner"\n`,
					"outside/okfit.toml": '[contribute]\nflow = "push"\n',
					"kit/okfit.toml": "",
				});
				yield* Effect.promise(() => symlink("../outside", join(dir, "kit", "inner")));
				const inner = (yield* setAt(dir)).checkouts.find((c) => c.name === "inner");
				assert.strictEqual(inner?.state, "invalid");
				assert.isTrue(Option.isNone(inner?.contribute ?? Option.some({})));
			}),
		),
	);

	it.effect("[submit] in a mounted bundle's own config is config-misplaced-key", () =>
		withDir("okfit-contribute-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": '[bundles.mm]\npath = "mm"\n',
					"mm/okfit.toml": '[bundle]\npath = "."\n\n[submit]\nsign = true\n',
				});
				const set = yield* setAt(dir);
				const entry = set.bundles.find((b) => b.name === "mm");
				assert.deepStrictEqual(
					entry?.issues.map((i) => i.code),
					["config-misplaced-key"],
				);
				assert.include(entry?.issues[0]?.message ?? "", "submit");
				assert.isUndefined(entry?.config.submit);
			}),
		),
	);

	it.effect("[settle] in a mounted bundle's own config is config-misplaced-key and is not read", () =>
		withDir("okfit-contribute-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": '[bundles.mm]\npath = "mm"\n',
					"mm/okfit.toml": '[bundle]\npath = "."\n\n[settle]\nsign_in_background = false\n',
				});
				const set = yield* setAt(dir);
				const entry = set.bundles.find((b) => b.name === "mm");
				assert.deepStrictEqual(
					entry?.issues.map((i) => i.code),
					["config-misplaced-key"],
				);
				assert.include(entry?.issues[0]?.message ?? "", "settle");
				assert.isUndefined(entry?.config.settle);
				assert.isUndefined(set.config.settle);
			}),
		),
	);
});
