import type { BundleEntry, BundleSet, ReferenceRoot } from "@okfit/engine";
import { Option } from "effect";

/**
 * The set bundle a reference root points at, found by location and never by name (a reference name is chosen by each
 * bundle and is not a bundle's name in the set). A present root matches the bundle whose root is that directory; a root
 * the repository does not hold here matches the declared bundle sitting at the same repository and path in a checkout.
 * `null` when no bundle of the set is there.
 *
 * @internal
 */
export const bundleAtRoot = (set: BundleSet, root: ReferenceRoot): string | null => {
	if (Option.isSome(root.local)) {
		const local = root.local.value;
		return set.bundles.find((entry) => entry.root === local || entry.realRoot === local)?.name ?? null;
	}
	const declaredAt = (entry: BundleEntry): boolean => {
		if (Option.isNone(entry.checkout)) return false;
		const name = entry.checkout.value;
		const checkout = set.checkouts.find((candidate) => candidate.name === name);
		if (checkout === undefined || checkout.repo !== root.repo) return false;
		const prefix = `${checkout.path}/`;
		return entry.root.startsWith(prefix) && entry.root.slice(prefix.length) === root.path;
	};
	return set.bundles.find(declaredAt)?.name ?? null;
};
