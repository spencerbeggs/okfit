import { assert, describe, it } from "@effect/vitest";
import type { BundleSet, ReferenceRoot } from "@okfit/engine";
import { Option } from "effect";
import { bundleAtRoot } from "../src/internal/referenceLanding.js";

/** A set whose one declared bundle `infra` sits at `/p/mounts/knowledge/infra`, in the checkout `knowledge` (repo `acme/knowledge`). */
const set = {
	checkouts: [{ name: "knowledge", repo: "acme/knowledge", path: "/p/mounts/knowledge" }],
	bundles: [{ name: "infra", root: "/p/mounts/knowledge/infra", checkout: Option.some("knowledge") }],
} as unknown as BundleSet;

/** A reference root into a repository that is not here, so only the declared location can match it. */
const root = (path: string, repo = "acme/knowledge"): ReferenceRoot =>
	({ name: "infra", repo, path, local: Option.none() }) as unknown as ReferenceRoot;

describe("bundleAtRoot, a reference root whose repository is not present here", () => {
	it("finds the declared bundle however the root's path is spelled", () => {
		for (const spelling of ["infra", "./infra", "infra/", "./infra/", "mounts/../infra", "infra//"]) {
			assert.strictEqual(bundleAtRoot(set, root(spelling)), "infra", spelling);
		}
	});

	it("finds nothing for another path, another repository or the repository's own root", () => {
		assert.isNull(bundleAtRoot(set, root("other")));
		assert.isNull(bundleAtRoot(set, root("infra/sub")));
		assert.isNull(bundleAtRoot(set, root("", "acme/knowledge")));
		assert.isNull(bundleAtRoot(set, root("infra", "acme/elsewhere")));
	});
});
