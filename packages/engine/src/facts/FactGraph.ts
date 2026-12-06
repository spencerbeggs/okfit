import type { Graph } from "effect";
import { Equal, Result } from "effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import type { UsageReason } from "./errors.js";
import { FactCycle, FactFailure, FactGraphUsageError } from "./errors.js";
import type { SnapshotNode } from "./snapshot.js";
import { buildSnapshot } from "./snapshot.js";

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

/**
 * Facts of one shape, one per key, each created on first use and removed explicitly.
 *
 * @internal
 */
export interface Family<A> {
	readonly name: string;
	/** The fact for `key`, created on first use. Its `name` is the family's and its `key` is `key`. */
	readonly get: (key: string) => Fact<A>;
	/** Drops the fact for `key`. `false` when there was none. */
	readonly remove: (key: string) => boolean;
	readonly keys: () => ReadonlyArray<string>;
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
	readonly family: <A>(name: string, build: (key: string) => Compute<A>, options?: NodeOptions<A>) => Family<A>;
	readonly commit: (changes: ReadonlyArray<Change>) => CommitResult;
	readonly get: <A>(fact: Fact<A>) => Result.Result<A, FactFailure>;
	readonly current: <A>(source: Source<A>) => A;
	readonly revision: (source: Source<unknown>) => number;
	/** Facts computed outside a commit (a first `get`) since the last call; clears them. */
	readonly takeLog: () => ReadonlyArray<Recomputed>;
	/**
	 * The live graph as an Effect `Graph`, for inspection and Mermaid output: every declared source, and every fact
	 * (or family member) that has been computed and not yet dropped; an edge runs from what is read to the fact that
	 * reads it. Read-only, and a copy: a later commit does not change a snapshot already taken.
	 */
	readonly snapshot: () => Graph.DirectedGraph<SnapshotNode, "feeds">;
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
	readonly key: string | undefined;
	/** Holds a `Result<A, FactFailure>`: a compute that threw is a failure value, never an exception. */
	readonly atom: Atom.Atom<Result.Result<unknown, FactFailure>>;
}

/**
 * Sets a source to a value, for a commit.
 *
 * @internal
 */
export const set = <A>(source: Source<A>, value: A): Change => ({ source, value }) as ValuedChange;

const defaultEquals = (previous: unknown, next: unknown): boolean => Equal.equals(previous, next);

/** Two successes compare by the fact's equality, two failures only when they are the same object. */
const resultEquals =
	(equals: (previous: unknown, next: unknown) => boolean) =>
	(previous: Result.Result<unknown, FactFailure>, next: Result.Result<unknown, FactFailure>): boolean => {
		if (previous._tag === "Success") return next._tag === "Success" && equals(previous.success, next.success);
		return next._tag === "Failure" && previous.failure === next.failure;
	};

/**
 * One compute in progress. `failure` is the root failure the graph itself raised inside it (a failed dependency, a
 * cycle, a usage error): the compute is failed with it even when its own code catches the throw.
 */
interface Frame {
	readonly record: FactRecord;
	readonly key: string | undefined;
	failure: FactFailure | undefined;
}

// Module-level, shared by every graph: `Atom.batch` and a running compute are process-wide, so a fact on one graph
// that reaches into another graph is caught too. Both are restored in `finally`, so a throw never poisons the process.
let committing = false;
/** The computes in progress, outermost first: the cycle path, and "a compute is running" for `get` and `commit`. */
const computing: Array<Frame> = [];

/**
 * Makes an empty graph over its own registry.
 *
 * @internal
 */
export const make = (): FactGraph => {
	const registry = AtomRegistry.make();
	const names = new Set<string>();
	const records = new WeakMap<object, SourceRecord | FactRecord>();
	/** The record of each atom this graph declared, for the snapshot: a registry node whose atom is not here is not ours. */
	const byAtom = new WeakMap<object, SourceRecord | FactRecord>();
	let buffer: Array<Recomputed> = [];
	let disposed = false;

	const usage = (reason: UsageReason, detail: string): never => {
		const error = new FactGraphUsageError({ reason, detail });
		const frame = computing[computing.length - 1];
		if (frame !== undefined) {
			frame.failure ??= new FactFailure({ fact: frame.record.name, key: frame.key, cause: error });
		}
		throw error;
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
		const record: SourceRecord = { kind: "source", name, atom, equals, revision: 0 };
		records.set(handle, record);
		byAtom.set(atom, record);
		return handle;
	};

	/**
	 * Builds the atom and handle of one fact: a plain fact (`keepAlive`, no key) or one member of a family (not kept
	 * alive: the family decides how long it lives).
	 */
	const build = <A>(
		name: string,
		key: string | undefined,
		compute: Compute<A>,
		options: NodeOptions<A> | undefined,
		keepAlive: boolean,
	): { readonly record: FactRecord; readonly handle: Fact<A> } => {
		const equals = (options?.equals ?? defaultEquals) as (previous: unknown, next: unknown) => boolean;
		const readable = Atom.withEquality(resultEquals(equals))(
			Atom.readable((get): Result.Result<unknown, FactFailure> => {
				const frame: Frame = { record, key, failure: undefined };
				// Recorded on the frame as well as thrown: a compute that catches the throw is failed all the same.
				const fail = (failure: FactFailure): never => {
					frame.failure ??= failure;
					throw failure;
				};
				const read = ((node) => {
					const target = recordOf(node);
					if (target.kind === "source") return get(target.atom);
					const loop = computing.findIndex((entry) => entry.record === target);
					if (loop >= 0) {
						const path = [...computing.slice(loop).map((entry) => entry.record.name), target.name];
						return fail(new FactFailure({ fact: name, key, cause: new FactCycle({ path }) }));
					}
					const held = get(target.atom);
					if (held._tag === "Failure") return fail(held.failure);
					return held.success;
				}) as Read;
				buffer.push({ name, key });
				computing.push(frame);
				try {
					const value = compute(read);
					return frame.failure === undefined ? Result.succeed(value) : Result.fail(frame.failure);
				} catch (error) {
					return Result.fail(frame.failure ?? new FactFailure({ fact: name, key, cause: error }));
				} finally {
					computing.pop();
				}
			}),
		);
		const record: FactRecord = { kind: "fact", name, key, atom: keepAlive ? Atom.keepAlive(readable) : readable };
		const handle: Fact<A> = { kind: "fact", name, key };
		records.set(handle, record);
		byAtom.set(record.atom, record);
		return { record, handle };
	};

	const fact = <A>(name: string, compute: Compute<A>, options?: NodeOptions<A>): Fact<A> => {
		claim(name);
		return build(name, undefined, compute, options, true).handle;
	};

	const family = <A>(name: string, member: (key: string) => Compute<A>, options?: NodeOptions<A>): Family<A> => {
		claim(name);
		// The family's own hold on each member: `mount` keeps the node, and so its value, until `release` runs.
		const members = new Map<string, { readonly handle: Fact<A>; release: () => void }>();
		return {
			name,
			get: (key) => {
				live();
				const held = members.get(key);
				if (held !== undefined) return held.handle;
				const { record, handle } = build(name, key, member(key), options, false);
				// Registered before `mount`: mounting computes the member, and a compute that asks for its own key finds it.
				const entry = { handle, release: () => {} };
				members.set(key, entry);
				entry.release = registry.mount(record.atom);
				return handle;
			},
			remove: (key) => {
				live();
				if (computing.length > 0) usage("nested-commit", "remove was called inside a fact's compute function");
				const held = members.get(key);
				if (held === undefined) return false;
				members.delete(key);
				held.release();
				return true;
			},
			keys: () => {
				live();
				return [...members.keys()];
			},
		};
	};

	const commit = (changes: ReadonlyArray<Change>): CommitResult => {
		live();
		if (committing) usage("nested-commit", "commit was called while another commit was running");
		if (computing.length > 0) usage("nested-commit", "commit was called inside a fact's compute function");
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
		if (computing.length > 0) usage("get-inside-compute", "get was called inside a fact's compute function; use read");
		const record = recordOf(node);
		if (record.kind !== "fact") usage("foreign-node", `"${record.name}" is not a fact`);
		return registry.get(record.atom) as Result.Result<A, FactFailure>;
	};

	const snapshot = (): Graph.DirectedGraph<SnapshotNode, "feeds"> => {
		live();
		return buildSnapshot(registry.getNodes().values(), (atom) => {
			const record = byAtom.get(atom);
			if (record === undefined) return undefined;
			return record.kind === "source"
				? { kind: "source", name: record.name, key: undefined, revision: record.revision }
				: { kind: "fact", name: record.name, key: record.key, revision: undefined };
		});
	};

	return {
		source,
		fact,
		family,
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
		snapshot,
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
