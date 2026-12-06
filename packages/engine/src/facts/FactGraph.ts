import { Equal, Result } from "effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import type { FactFailure, UsageReason } from "./errors.js";
import { FactGraphUsageError } from "./errors.js";

/**
 * A named input of the graph. `A` is carried as a phantom type.
 *
 * @internal
 */
export interface Source<A> {
	readonly kind: "source";
	readonly name: string;
	/** Never set; keeps `A` in the type. */
	readonly phantom?: A;
}

/**
 * A named derived value of the graph. `A` is carried as a phantom type.
 *
 * @internal
 */
export interface Fact<A> {
	readonly kind: "fact";
	readonly name: string;
	readonly key: string | undefined;
	/** Never set; keeps `A` in the type. */
	readonly phantom?: A;
}

/**
 * Reads a node from inside a fact's compute function, recording the dependency.
 *
 * @internal
 */
export type Read = <A>(node: Source<A> | Fact<A>) => A;

/**
 * A fact's compute function: synchronous, reading only through `read`.
 *
 * @internal
 */
export type Compute<A> = (read: Read) => A;

/**
 * Options of a source or a fact.
 *
 * @internal
 */
export interface NodeOptions<A> {
	/** Replaces `Equal.equals` as the test that a new value is the old one. */
	readonly equals?: (previous: A, next: A) => boolean;
}

/**
 * One source set to one value. Opaque; built only by {@link set}.
 *
 * @internal
 */
export interface Change {
	readonly source: Source<unknown>;
}

/**
 * One fact computation, named by the fact and its family key.
 *
 * @internal
 */
export interface Recomputed {
	readonly name: string;
	readonly key: string | undefined;
}

/** The change `set` builds: the opaque {@link Change} plus the value it carries. */
interface ValuedChange extends Change {
	readonly value: unknown;
}

/**
 * What a commit did.
 *
 * @internal
 */
export interface CommitResult {
	/** Names of the sources whose revision moved, in the order given. */
	readonly changed: ReadonlyArray<string>;
	/** Every fact the commit recomputed, in the order computed. */
	readonly recomputed: ReadonlyArray<Recomputed>;
}

/**
 * A dependency graph of sources and memoized facts, with early cutoff.
 *
 * @internal
 */
export interface FactGraph {
	readonly source: <A>(name: string, initial: A, options?: NodeOptions<A>) => Source<A>;
	readonly fact: <A>(name: string, compute: Compute<A>, options?: NodeOptions<A>) => Fact<A>;
	readonly commit: (changes: ReadonlyArray<Change>) => CommitResult;
	readonly get: <A>(fact: Fact<A>) => Result.Result<A, FactFailure>;
	readonly current: <A>(source: Source<A>) => A;
	readonly revision: (source: Source<unknown>) => number;
	/** Facts computed outside a commit (a first `get`) since the last call; clears them. */
	readonly takeLog: () => ReadonlyArray<Recomputed>;
	readonly dispose: () => void;
}

interface SourceRecord {
	readonly kind: "source";
	readonly name: string;
	readonly atom: Atom.Writable<unknown, unknown>;
	readonly equals: (previous: unknown, next: unknown) => boolean;
	revision: number;
}

interface FactRecord {
	readonly kind: "fact";
	readonly name: string;
	readonly atom: Atom.Atom<unknown>;
}

/**
 * Sets a source to a value, for a commit.
 *
 * @internal
 */
export const set = <A>(source: Source<A>, value: A): Change => ({ source, value }) as ValuedChange;

const defaultEquals = (previous: unknown, next: unknown): boolean => Equal.equals(previous, next);

// Module-level, shared by every graph: `Atom.batch` and a running compute are process-wide, so a fact on one graph
// that reaches into another graph is caught too. Both are restored in `finally`, so a throw never poisons the process.
let committing = false;
let computing = 0;

/**
 * Makes an empty graph over its own registry.
 *
 * @internal
 */
export const make = (): FactGraph => {
	const registry = AtomRegistry.make();
	const names = new Set<string>();
	const records = new WeakMap<object, SourceRecord | FactRecord>();
	let buffer: Array<Recomputed> = [];
	let disposed = false;

	const usage = (reason: UsageReason, detail: string): never => {
		throw new FactGraphUsageError({ reason, detail });
	};
	const live = (): void => {
		if (disposed) usage("disposed", "the graph was disposed");
	};
	const claim = (name: string): void => {
		live();
		if (names.has(name)) usage("duplicate-name", `a node named "${name}" already exists`);
		names.add(name);
	};
	const recordOf = (node: object): SourceRecord | FactRecord => {
		const record = records.get(node);
		if (record === undefined) usage("foreign-node", "the node was not declared on this graph");
		return record as SourceRecord | FactRecord;
	};
	const sourceOf = (node: object): SourceRecord => {
		const record = recordOf(node);
		if (record.kind !== "source") usage("foreign-node", `"${record.name}" is not a source`);
		return record as SourceRecord;
	};

	const source = <A>(name: string, initial: A, options?: NodeOptions<A>): Source<A> => {
		claim(name);
		const equals = (options?.equals ?? defaultEquals) as (previous: unknown, next: unknown) => boolean;
		// Not Atom.make: it reads a function value as a read function and an Effect as asynchronous.
		const atom = Atom.keepAlive(
			Atom.withEquality(equals)(
				Atom.writable<unknown, unknown>(
					() => initial,
					(ctx, value) => ctx.setSelf(value),
				),
			),
		);
		registry.get(atom);
		const handle: Source<A> = { kind: "source", name };
		records.set(handle, { kind: "source", name, atom, equals, revision: 0 });
		return handle;
	};

	const fact = <A>(name: string, compute: Compute<A>, options?: NodeOptions<A>): Fact<A> => {
		claim(name);
		const key = undefined;
		const equals = (options?.equals ?? defaultEquals) as (previous: unknown, next: unknown) => boolean;
		const atom = Atom.keepAlive(
			Atom.withEquality(equals)(
				Atom.readable((get) => {
					buffer.push({ name, key });
					computing++;
					try {
						return compute(((node) => get(recordOf(node).atom)) as Read);
					} finally {
						computing--;
					}
				}),
			),
		);
		const handle: Fact<A> = { kind: "fact", name, key };
		records.set(handle, { kind: "fact", name, atom });
		return handle;
	};

	const commit = (changes: ReadonlyArray<Change>): CommitResult => {
		live();
		if (committing) usage("nested-commit", "commit was called while another commit was running");
		if (computing > 0) usage("nested-commit", "commit was called inside a fact's compute function");
		// Last write per source wins; the order is that of the first mention.
		const pending = new Map<SourceRecord, unknown>();
		for (const change of changes) {
			pending.set(sourceOf(change.source), (change as ValuedChange).value);
		}
		const changed: Array<string> = [];
		const outside = buffer;
		buffer = [];
		committing = true;
		try {
			Atom.batch(() => {
				for (const [record, value] of pending) {
					if (record.equals(registry.get(record.atom), value)) continue;
					registry.set(record.atom, value);
					record.revision++;
					changed.push(record.name);
				}
			});
			return { changed, recomputed: buffer };
		} finally {
			committing = false;
			buffer = outside;
		}
	};

	const get = <A>(node: Fact<A>): Result.Result<A, FactFailure> => {
		live();
		if (computing > 0) usage("get-inside-compute", "get was called inside a fact's compute function; use read");
		const record = recordOf(node);
		if (record.kind !== "fact") usage("foreign-node", `"${record.name}" is not a fact`);
		return Result.succeed(registry.get(record.atom) as A);
	};

	return {
		source,
		fact,
		commit,
		get,
		current: <A>(node: Source<A>): A => {
			live();
			return registry.get(sourceOf(node).atom) as A;
		},
		revision: (node) => {
			live();
			return sourceOf(node).revision;
		},
		takeLog: () => {
			live();
			const out = buffer;
			buffer = [];
			return out;
		},
		dispose: () => {
			if (disposed) return;
			disposed = true;
			registry.dispose();
		},
	};
};
