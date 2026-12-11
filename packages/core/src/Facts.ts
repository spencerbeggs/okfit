import type { LoadedBundle, ParsedFile } from "./Bundle.js";
import type { CheckScope } from "./Check.js";
import type { LinkTargets } from "./Graph.js";

/**
 * The name of one fact a check reads: a typed handle, never a value. `scope` is the widest unit the fact
 * covers, so a document-scope check may read a bundle-scope fact and a bundle-scope check may not read a
 * document-scope one. `A` is the type of the fact's value.
 *
 * @public
 */
export interface FactKey<A> {
	readonly _tag: "FactKey";
	readonly name: string;
	readonly scope: CheckScope;
	/** Type-level only: carries `A` so a read's value type can be inferred from its key. Never present at run time. */
	readonly _A?: A;
}

const key = <A>(name: string, scope: CheckScope): FactKey<A> => ({ _tag: "FactKey", name, scope });

/**
 * The facts the engine always supplies to a check.
 *
 * @public
 */
export const Facts = {
	/** One document's parse: its concept (when it is one), its parse findings, its index or log. */
	Document: key<ParsedFile>("Document", "document"),
	/** What every document's links resolve against: the bundle's files, concept ids and heading slugs. */
	LinkTargets: key<LinkTargets>("LinkTargets", "bundle"),
	/** The assembled bundle. */
	Bundle: key<LoadedBundle>("Bundle", "bundle"),
} as const;
