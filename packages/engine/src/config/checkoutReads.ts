import { inDeclaredCheckout } from "@okfit/profiles";
import type { Effect } from "effect";
import { Option } from "effect";
import type { BundleEntry } from "./set.js";

/**
 * The git trust a bundle's reads run under. A bundle that sits in a declared checkout is another repository's content,
 * so its reads get `@effected/git`'s strict allow-list back (`inDeclaredCheckout`) around the pin form the
 * consumer-repository reads ask for; any other bundle, or a call with no entry, is left to the read's own scope.
 *
 * @internal
 */
export const checkoutReads =
	(entry: Pick<BundleEntry, "checkout"> | undefined) =>
	<A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
		entry !== undefined && Option.isSome(entry.checkout) ? inDeclaredCheckout(self) : self;
