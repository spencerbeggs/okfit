import { asConsumerRepository, asDeclaredCheckout } from "@okfit/profiles";
import type { Effect } from "effect";
import { Option } from "effect";
import type { BundleEntry } from "./set.js";

/**
 * The git trust a bundle's reads run under, from where the resolver placed it. A bundle in no declared checkout sits in
 * the consumer's own repository: its reads get the pin form of the kit's untrusted mode (`asConsumerRepository`). A
 * bundle in a declared checkout is sealed under the strict allow-list (`asDeclaredCheckout`). With no entry nothing is
 * granted, so the reads stay strict: a caller that does not know whose repository it reads fails closed.
 *
 * @public
 */
export const repositoryTrustFor =
	(entry: Pick<BundleEntry, "checkout"> | undefined) =>
	<A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
		entry === undefined ? self : Option.isSome(entry.checkout) ? asDeclaredCheckout(self) : asConsumerRepository(self);
