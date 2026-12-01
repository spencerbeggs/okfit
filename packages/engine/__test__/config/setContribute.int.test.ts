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

	it.effect("a checkout without one has Option.none()", () =>
		withDir("okfit-contribute-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": consumer,
					"kit/okfit.toml": '[bundle_set]\ndiscover = ["*/okfit.toml"]\n',
					"kit/kb/okfit.toml": '[bundle]\npath = "."\n',
				});
				assert.deepStrictEqual(Option.isNone((yield* setAt(dir)).checkouts[0]?.contribute ?? Option.some(0)), true);
				yield* writeTree(dir, { "okfit.toml": consumer, "kit/kb/okfit.toml": '[bundle]\npath = "."\n' });
				assert.deepStrictEqual(Option.isNone((yield* setAt(dir)).checkouts[0]?.contribute ?? Option.some(0)), true);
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
});
