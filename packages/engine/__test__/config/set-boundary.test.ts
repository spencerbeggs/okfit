// The checkout boundary as one rule (boundary-rule.md): a symbolic link that physically lives inside a declared
// checkout may not lead outside that checkout; a link stored anywhere else is the consumer's and is followed. These
// cases are the path shapes the per-route checks missed: whoever names the path, and however it is spelled, a link
// stored in a checkout is held to it.

import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { withDir } from "../utils/git.js";
import { entryNamed, recordedSetAt, setAt, touching, writeTree } from "../utils/set.js";

const OWN = '[bundle]\npath = "."\n';
const SECRET = (prefix: string) => ({
	[`${prefix}/okfit.toml`]: OWN,
	[`${prefix}/index.md`]: "# Secret\n",
	[`${prefix}/leak.md`]: "leak\n",
});
const shared = (access: "read" | "read-write", extra = "") =>
	`[checkouts.shared]\nrepo = "acme/shared"\npath = "bundles/shared"\naccess = "${access}"\n${extra}`;

/** Asserts one `bundle-config-invalid` finding that names the checkout the link lives in and the link. */
const assertLeaves = (
	issues: ReadonlyArray<{ readonly code: string; readonly message: string }>,
	checkout: string,
	link: string,
) => {
	assert.strictEqual(issues.length, 1, JSON.stringify(issues));
	assert.strictEqual(issues[0]?.code, "bundle-config-invalid");
	assert.include(issues[0]?.message ?? "", `checkout "${checkout}"`);
	assert.include(issues[0]?.message ?? "", "leaves the checkout");
	assert.include(issues[0]?.message ?? "", link);
};

describe("a consumer alias into a checkout (boundary rule, case 1)", () => {
	it.effect(
		"[bundles.kit] through a consumer link to a checkout's link out is invalid and nothing outside is touched",
		() =>
			withDir("okfit-alias-", (dir) =>
				Effect.gen(function* () {
					yield* writeTree(dir, {
						"okfit.toml": `${shared("read")}[bundles.kit]\npath = "alias/kit"\n`,
						"bundles/shared/README.md": "checkout\n",
						...SECRET("outside"),
					});
					yield* Effect.promise(async () => {
						await symlink("bundles/shared", join(dir, "alias"));
						await symlink("../../outside", join(dir, "bundles", "shared", "kit"));
					});
					const { set, calls, gitCalls } = yield* recordedSetAt(dir);
					const kit = entryNamed(set, "kit");
					assert.strictEqual(kit.state, "invalid");
					assert.strictEqual(kit.configPath, undefined);
					assert.strictEqual(kit.access, "read");
					assertLeaves(kit.issues, "shared", join(dir, "bundles", "shared", "kit"));
					assert.isAbove(calls.length, 0);
					assert.deepStrictEqual(touching(calls, join(dir, "outside"), join(dir, "bundles", "shared", "kit")), []);
					assert.deepStrictEqual(gitCalls, []);
				}),
			),
	);

	it.effect(
		"the same alias over a real directory in a read checkout is present and read, access omitted (case 2)",
		() =>
			withDir("okfit-alias-", (dir) =>
				Effect.gen(function* () {
					yield* writeTree(dir, {
						"okfit.toml": `${shared("read")}[bundles.kit]\npath = "alias/kit"\n`,
						"bundles/shared/kit/okfit.toml": OWN,
						"bundles/shared/kit/index.md": "# kit\n",
					});
					yield* Effect.promise(() => symlink("bundles/shared", join(dir, "alias")));
					const kit = entryNamed(yield* setAt(dir), "kit");
					assert.strictEqual(kit.state, "present");
					assert.strictEqual(kit.access, "read");
					assert.deepStrictEqual(kit.checkout, Option.some("shared"));
					assert.deepStrictEqual(kit.issues, []);
				}),
			),
	);
});

describe("nested checkouts (boundary rule, cases 3 and 4)", () => {
	const inner = (access: "read" | "read-write") =>
		`[checkouts.inner]\nrepo = "acme/inner"\npath = "bundles/shared/inner"\naccess = "${access}"\nbundles = ["team"]\n`;

	it.effect("an inner checkout whose path is a link out of the outer one contributes no bundles and one finding", () =>
		withDir("okfit-nest-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": `${shared("read")}${inner("read-write")}`,
					"bundles/shared/README.md": "outer\n",
					...SECRET("outside/team"),
				});
				yield* Effect.promise(() => symlink("../../outside", join(dir, "bundles", "shared", "inner")));
				const { set, calls, gitCalls } = yield* recordedSetAt(dir);
				assert.deepStrictEqual(
					set.bundles.map((b) => b.name),
					[],
				);
				assert.strictEqual(set.checkouts.find((c) => c.name === "inner")?.state, "invalid");
				assert.strictEqual(set.checkouts.find((c) => c.name === "shared")?.state, "present");
				assertLeaves(set.issues, "shared", join(dir, "bundles", "shared", "inner"));
				assert.include(set.issues[0]?.message ?? "", 'checkout "inner"');
				assert.deepStrictEqual(touching(calls, join(dir, "outside"), join(dir, "bundles", "shared", "inner")), []);
				assert.deepStrictEqual(gitCalls, []);
			}),
		),
	);

	it.effect(
		"an inner checkout that is a real directory inside the outer one serves its bundles at the narrowest access",
		() =>
			withDir("okfit-nest-", (dir) =>
				Effect.gen(function* () {
					yield* writeTree(dir, {
						"okfit.toml": `${shared("read")}${inner("read-write")}`,
						"bundles/shared/inner/team/okfit.toml": OWN,
						"bundles/shared/inner/team/index.md": "# team\n",
					});
					const set = yield* setAt(dir);
					const team = entryNamed(set, "team");
					assert.strictEqual(team.state, "present");
					// outer read, inner read-write: read
					assert.strictEqual(team.access, "read");
					assert.deepStrictEqual(team.checkout, Option.some("inner"));
					assert.deepStrictEqual(set.issues, []);
				}),
			),
	);
});
