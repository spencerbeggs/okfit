import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve as resolve$1, sep } from "node:path";
import { stdin, stdout } from "node:process";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir, userInfo } from "node:os";
// src/guard/roots.ts
/** A plain object (not an array, not null). */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const asArray = (value) => Array.isArray(value) ? value : [];
const readSource = (value) => isRecord(value) && typeof value.path === "string" && typeof value.tier === "string" ? {
	path: value.path,
	tier: value.tier
} : void 0;
const readEntry = (value) => isRecord(value) && typeof value.name === "string" && typeof value.path === "string" && typeof value.access === "string" ? {
	name: value.name,
	path: value.path,
	access: value.access,
	declaredIn: typeof value.declared_in === "string" ? value.declared_in : "project"
} : void 0;
const defined = (value) => value !== void 0;
/** The tiers `declared_in: "project"` merges, in the order the CLI reads them. */
const MERGED_TIERS = [
	"system",
	"user",
	"project"
];
const tierList = (tiers) => tiers.length <= 1 ? tiers[0] ?? "project" : `${tiers.slice(0, -1).join(", ")} or ${tiers[tiers.length - 1]}`;
/**
* Where an entry was declared. `declared_in` says `local` or `project`, and `project` covers every merged tier
* (system, user and project), so the merged sources decide the wording: one file is named by its tier and path,
* several files of one tier by the tier alone, and files of several tiers by every candidate tier and path.
*/
const whereText = (declaredIn, sources) => {
	if (declaredIn === "local") {
		const local = sources.filter((source) => source.tier === "local");
		return local.length === 1 && local[0] !== void 0 ? `the local config file (${local[0].path})` : "the local config file";
	}
	const merged = sources.filter((source) => source.tier !== "local");
	const tiers = MERGED_TIERS.filter((tier) => merged.some((source) => source.tier === tier));
	const label = `the ${tierList(tiers)} config`;
	if (merged.length === 1 && merged[0] !== void 0) return `${label} (${merged[0].path})`;
	return tiers.length > 1 ? `${label} (${merged.map((source) => source.path).join(", ")})` : label;
};
/** Whether `path` is `root` or lies beneath it, by path segments. */
const isInside = (path, root) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
/** `undefined` when the value is not a context envelope (no string `project_root`). */
const readEnvelope = (value) => {
	if (!isRecord(value) || typeof value.project_root !== "string") return void 0;
	const projectRoot = value.project_root;
	const sources = asArray(value.config_sources).map(readSource).filter(defined);
	const roots = [];
	const readCheckoutPaths = [];
	for (const checkout of asArray(value.checkouts).map(readEntry).filter(defined)) {
		if (checkout.access !== "read") continue;
		const path = resolve$1(projectRoot, checkout.path);
		readCheckoutPaths.push(path);
		roots.push({
			path,
			kind: "checkout",
			name: checkout.name,
			where: whereText(checkout.declaredIn, sources)
		});
	}
	for (const bundle of asArray(value.bundles).map(readEntry).filter(defined)) {
		if (bundle.access !== "read") continue;
		const path = resolve$1(projectRoot, bundle.path);
		if (readCheckoutPaths.some((root) => isInside(path, root))) continue;
		roots.push({
			path,
			kind: "bundle",
			name: bundle.name,
			where: whereText(bundle.declaredIn, sources)
		});
	}
	return {
		projectRoot,
		cliVersion: typeof value.cli_version === "string" ? value.cli_version : "",
		roots,
		configFiles: sources.map((source) => source.path)
	};
};
// src/guard/cache.ts
const TTL_MS = 6e4;
const isStringArray = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");
const isEnvelope = (value) => isRecord(value) && typeof value.projectRoot === "string" && typeof value.cliVersion === "string" && isStringArray(value.configFiles) && Array.isArray(value.roots) && value.roots.every((root) => isRecord(root) && typeof root.path === "string" && (root.kind === "checkout" || root.kind === "bundle") && typeof root.name === "string" && typeof root.where === "string");
const isStored = (value) => isRecord(value) && value.version === 1 && typeof value.at === "number" && (value.envelope === null || isEnvelope(value.envelope)) && Array.isArray(value.stamps) && value.stamps.every((stamp) => isRecord(stamp) && typeof stamp.path === "string" && (stamp.mtimeMs === null || typeof stamp.mtimeMs === "number"));
const mtimeOf = (path, link = false) => {
	try {
		return (link ? lstatSync(path) : statSync(path)).mtimeMs;
	} catch {
		return null;
	}
};
const stampsFor = (projectDir, envelope) => {
	const paths = /* @__PURE__ */ new Set([projectDir, join(projectDir, ".config")]);
	if (envelope !== null) {
		paths.add(envelope.projectRoot);
		for (const file of envelope.configFiles) {
			paths.add(file);
			paths.add(dirname(file));
		}
	}
	const bin = join(projectDir, "node_modules", ".bin", "okfit");
	return [...[...paths].map((path) => ({
		path,
		mtimeMs: mtimeOf(path)
	})), {
		path: bin,
		mtimeMs: mtimeOf(bin, true),
		link: true
	}];
};
const isFresh = (stored, now) => {
	if (!stored.stamps.some((stamp) => stamp.link === true)) return false;
	if (!stored.stamps.every((stamp) => mtimeOf(stamp.path, stamp.link === true) === stamp.mtimeMs)) return false;
	return !(stored.envelope === null || stored.envelope.configFiles.length === 0) || now >= stored.at && now - stored.at < TTL_MS;
};
const fileFor = (cacheDir, projectDir) => join(cacheDir, `${createHash("sha256").update(projectDir).digest("hex").slice(0, 32)}.json`);
const ownerOnly = (path, wantDirectory) => {
	try {
		const info = lstatSync(path);
		if (wantDirectory ? !info.isDirectory() : !info.isFile()) return false;
		if (typeof process.getuid !== "function") return true;
		return info.uid === process.getuid() && (info.mode & 63) === 0;
	} catch {
		return false;
	}
};
const readCached = (file) => {
	if (!ownerOnly(file, false)) return void 0;
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		return isStored(parsed) ? parsed : void 0;
	} catch {
		return;
	}
};
const store = (file, stored) => {
	const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		writeFileSync(temp, JSON.stringify(stored), { mode: 384 });
		renameSync(temp, file);
	} catch {
		try {
			rmSync(temp, { force: true });
		} catch {}
	}
};
const prepareCacheDir = (cacheDir) => {
	try {
		mkdirSync(cacheDir, {
			recursive: true,
			mode: 448
		});
	} catch {}
	return ownerOnly(cacheDir, true);
};
/** The current snapshot for a project, from the cache when it is still valid, else from the CLI (and stored). `undefined` when neither works. */
const loadSnapshot = (projectDir, deps) => {
	const now = (deps.now ?? Date.now)();
	const usable = prepareCacheDir(deps.cacheDir);
	const file = fileFor(deps.cacheDir, projectDir);
	if (usable) {
		const cached = readCached(file);
		if (cached !== void 0 && isFresh(cached, now)) return cached.envelope === null ? void 0 : {
			version: 1,
			envelope: cached.envelope,
			stamps: cached.stamps,
			at: cached.at
		};
	}
	let envelope;
	try {
		envelope = readEnvelope(deps.context());
	} catch {
		envelope = void 0;
	}
	const stored = {
		version: 1,
		envelope: envelope ?? null,
		stamps: stampsFor(projectDir, envelope ?? null),
		at: now
	};
	if (usable) store(file, stored);
	return envelope === void 0 ? void 0 : {
		version: 1,
		envelope,
		stamps: stored.stamps,
		at: now
	};
};
const defaultCacheDir = () => {
	let who;
	try {
		const info = userInfo();
		who = info.uid >= 0 ? String(info.uid) : info.username;
	} catch {
		who = process.env.USER ?? process.env.USERNAME ?? "user";
	}
	return join(tmpdir(), `okfit-guard-${who}`);
};
/** Resolves the CLI as the hooks do: $OKFIT_CLI_CMD (word-split), <projectDir>/node_modules/.bin/okfit, then `okfit` on PATH. */
const runContext = (projectDir, env) => {
	try {
		const override = env.OKFIT_CLI_CMD;
		let command;
		if (override !== void 0 && override !== "") command = override.split(/\s+/).filter((word) => word !== "");
		else {
			const local = join(projectDir, "node_modules", ".bin", "okfit");
			command = [existsSync(local) ? local : "okfit"];
		}
		const [program, ...args] = command;
		if (program === void 0) return void 0;
		const out = execFileSync(program, [
			...args,
			"context",
			"--format",
			"json"
		], {
			cwd: projectDir,
			env,
			timeout: 8e3,
			maxBuffer: 16777216,
			stdio: [
				"ignore",
				"pipe",
				"ignore"
			],
			encoding: "utf8"
		});
		return JSON.parse(out);
	} catch {
		return;
	}
};
// src/guard/deadline.ts
/** Thrown by a `Deadline` once its time is up; `decide` turns it into the too-complex refusal. */
var DeadlineExceeded = class extends Error {};
/** A deadline that never passes, for callers with no budget (the validate hook). */
const noDeadline = () => {};
/** A deadline that passes when `now()` is later than `at`. */
const deadlineAt = (at, now) => () => {
	if (now() > at) throw new DeadlineExceeded();
};
// src/guard/patch.ts
/**
* A header line of an apply_patch body that names a file it writes, deletes or moves a file to: any case, any
* spaces or tabs after `***`, between the words and around the colon. Looser than the reference grammar, since
* Copilot's own parser is unknown and a wrong match costs only a false deny.
*/
const HEADER = /^\*\*\*\s*(?:add\s+file|update\s+file|delete\s+file|move\s+to)\s*:\s*(.+)$/i;
/**
* The files an apply_patch body (the `*** Begin Patch` … `*** End Patch` format Copilot's apply_patch tool takes)
* adds, updates, deletes or moves a file to, each resolved against `cwd`. It reads at least as loosely as the
* reference parser (OpenAI codex `apply-patch`): every line is trimmed, so padding, indentation and a heredoc
* wrapper (`apply_patch <<'EOF'`) do not hide a header, and no `*** Begin Patch` line is required. Reading too
* much costs a false deny; an added (`+`) or removed (`-`) line never matches, since a header opens with `***`.
*/
const patchTargets = (patch, cwd) => {
	const out = [];
	for (const line of patch.split(/\r?\n/)) {
		const path = HEADER.exec(line.trim())?.[1]?.trim();
		if (path !== void 0 && path !== "") out.push({
			path,
			cwd
		});
	}
	return out;
};
// src/guard/path.ts
const nodeRealPath = (path) => {
	try {
		return realpathSync.native(path);
	} catch {
		return;
	}
};
const nodeReadLink = (path) => {
	try {
		return readlinkSync(path);
	} catch {
		return;
	}
};
/** How many dangling links one target may pass through before it is given up on (a loop never resolves). */
const MAX_LINK_HOPS = 16;
/**
* The real path of the deepest existing ancestor of `absolute`, with the unresolved remainder appended. A
* component that does not exist but is a dangling symbolic link is replaced by its target, so a write through it
* is judged where it would land. Gives up and returns `absolute` after `hops` links.
*/
const realWithRemainder = (absolute, real, readLink, hops, check) => {
	let current = absolute;
	const pieces = [];
	const withRest = (base) => pieces.length === 0 ? base : join(base, ...pieces.reverse());
	for (;;) {
		check();
		const resolved = real(current);
		if (resolved !== void 0) return withRest(resolved);
		const link = readLink(current);
		if (link !== void 0) {
			if (hops <= 0) return absolute;
			return withRest(realWithRemainder(resolve$1(dirname(current), link), real, readLink, hops - 1, check));
		}
		const parent = dirname(current);
		if (parent === current) return absolute;
		pieces.push(relative(parent, current));
		current = parent;
	}
};
/** A resolved path longer than this many bytes is not checked: the guard denies it. */
const MAX_PATH_BYTES = 4096;
/** Whether a target, resolved against its directory, is too long to check. */
const tooLong = (target, cwd) => Buffer.byteLength(isAbsolute(target) ? target : join(cwd, target)) > MAX_PATH_BYTES;
/**
* The root a target falls under, or `undefined`. A target matches when its absolute path as written, or its real
* path (the real path of its deepest existing ancestor plus the remainder), is the root's path or real path, or
* lies beneath one of them. A root that does not exist matches nothing. `check` runs on every step of the walk.
*/
const rootOf = (target, cwd, roots, real, readLink = nodeReadLink, check = noDeadline) => {
	const written = resolve$1(isAbsolute(target) ? target : join(cwd, target));
	const candidates = [written, realWithRemainder(written, real, readLink, MAX_LINK_HOPS, check)];
	for (const root of roots) {
		const realRoot = real(root.path);
		if (realRoot === void 0) continue;
		const bases = [resolve$1(root.path), realRoot];
		if (candidates.some((candidate) => bases.some((base) => isInside(candidate, base)))) return root;
	}
};
/**
* The root a glob target could reach, or `undefined`: its literal directory lies inside the root, or the root lies
* below that directory and the patterns match the root's path components as far as they go (so the glob names the
* root, an ancestor of it, or something beneath it). Real paths are compared as in `rootOf`.
*/
const globRootOf = (dir, cwd, glob, roots, real, readLink = nodeReadLink, check = noDeadline) => {
	const written = resolve$1(isAbsolute(dir) ? dir : join(cwd, dir));
	const candidates = [written, realWithRemainder(written, real, readLink, MAX_LINK_HOPS, check)];
	for (const root of roots) {
		const realRoot = real(root.path);
		if (realRoot === void 0) continue;
		for (const base of [resolve$1(root.path), realRoot]) for (const candidate of candidates) {
			check();
			if (isInside(candidate, base)) return root;
			if (!isInside(base, candidate)) continue;
			if (glob === "open") return root;
			const parts = relative(candidate, base).split(sep);
			if (glob.slice(0, parts.length).every((pattern, i) => pattern.test(parts[i] ?? ""))) return root;
		}
	}
};
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/Pipeable.js
/**
* The `Pipeable` module defines the shared interface and implementation helpers
* for values that support Effect-style method chaining with `.pipe(...)`.
*
* A `Pipeable` value can pass itself through a sequence of unary functions from
* left to right, so code can be written as `value.pipe(f, g, h)` instead of
* deeply nesting calls. This is the method form used by many Effect data types
* to compose transformations, validations, and effectful operations while
* keeping the original value as the starting point of the pipeline.
*
* @stability stable
* @since 2.0.0
*/
/**
* Applies a `pipe` method's variadic arguments to an initial value from left
* to right.
*
* **When to use**
*
* Use to implement a custom `.pipe(...)` method from JavaScript's `arguments`
* object.
*
* **Details**
*
* This helper is intended for implementing `Pipeable.pipe` methods that
* receive JavaScript's `arguments` object. With no functions it returns the
* original value; otherwise it feeds each result into the next function.
*
* **Example** (Implementing a pipe method)
*
* ```ts import.meta.vitest
* import { Pipeable } from "effect"
*
* class NumberBox {
*   constructor(readonly value: number) {}
*
*   pipe(..._fns: ReadonlyArray<(value: number) => number>): number {
*     return Pipeable.pipeArguments(this.value, arguments) as number
*   }
* }
*
* const result = new NumberBox(5).pipe(
*   (n) => n + 2,
*   (n) => n * 3
* )
* result // => 21
* ```
*
* @stability stable
* @category combinators
* @since 2.0.0
*/
const pipeArguments = (self, args) => {
	switch (args.length) {
		case 0: return self;
		case 1: return args[0](self);
		case 2: return args[1](args[0](self));
		case 3: return args[2](args[1](args[0](self)));
		case 4: return args[3](args[2](args[1](args[0](self))));
		case 5: return args[4](args[3](args[2](args[1](args[0](self)))));
		case 6: return args[5](args[4](args[3](args[2](args[1](args[0](self))))));
		case 7: return args[6](args[5](args[4](args[3](args[2](args[1](args[0](self)))))));
		case 8: return args[7](args[6](args[5](args[4](args[3](args[2](args[1](args[0](self))))))));
		case 9: return args[8](args[7](args[6](args[5](args[4](args[3](args[2](args[1](args[0](self)))))))));
		default: {
			let ret = self;
			for (let i = 0, len = args.length; i < len; i++) ret = args[i](ret);
			return ret;
		}
	}
};
/**
* Reusable prototype that implements `Pipeable.pipe`.
*
* **When to use**
*
* Use when classes or object prototypes can reuse this value when they need the
* standard pipe implementation backed by `pipeArguments`.
*
* @stability stable
* @category prototypes
* @since 3.15.0
*/
const Prototype$1 = { pipe() {
	return pipeArguments(this, arguments);
} };
/**
* Provides a base constructor whose instances implement the standard `Pipeable.pipe`
* method.
*
* **When to use**
*
* Use when you need to define a class that supports Effect-style method
* chaining through `.pipe(...)`.
*
* @stability stable
* @category constructors
* @since 3.15.0
*/
const Class$2 = /*#__PURE__*/ function() {
	function PipeableBase() {}
	PipeableBase.prototype = Prototype$1;
	return PipeableBase;
}();
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/Function.js
/**
* Creates a function that can be called in data-first style or data-last
* (`pipe`-friendly) style.
*
* **When to use**
*
* Use to expose one implementation through both direct and `pipe`-friendly
* call styles.
*
* **Details**
*
* Pass either the arity of the uncurried function or a predicate that decides
* whether the current call is data-first. Arity is the common case. Use a
* predicate when optional arguments make arity ambiguous.
*
* **Example** (Selecting data-first or data-last style by arity)
*
* ```ts import.meta.vitest
* import { Function, pipe } from "effect"
*
* const sum = Function.dual<
*   (that: number) => (self: number) => number,
*   (self: number, that: number) => number
* >(2, (self, that) => self + that)
*
* sum(2, 3) // => 5
* pipe(2, sum(3)) // => 5
* ```
*
* **Example** (Defining overloads with call signatures)
*
* ```ts import.meta.vitest
* import { Function, pipe } from "effect"
*
* const sum: {
*   (that: number): (self: number) => number
*   (self: number, that: number): number
* } = Function.dual(2, (self: number, that: number): number => self + that)
*
* sum(2, 3) // => 5
* pipe(2, sum(3)) // => 5
* ```
*
* **Example** (Selecting data-first or data-last style with a predicate)
*
* ```ts import.meta.vitest
* import { Function, pipe } from "effect"
*
* const sum = Function.dual<
*   (that: number) => (self: number) => number,
*   (self: number, that: number) => number
* >(
*   (args) => args.length === 2,
*   (self, that) => self + that
* )
*
* sum(2, 3) // => 5
* pipe(2, sum(3)) // => 5
* ```
*
* @stability stable
* @category combinators
* @since 2.0.0
*/
const dual = function(arity, body) {
	if (typeof arity === "function") return function() {
		return arity(arguments) ? body.apply(this, arguments) : (self) => body(self, ...arguments);
	};
	switch (arity) {
		case 0:
		case 1: throw new RangeError(`Invalid arity ${arity}`);
		case 2: return function(a, b) {
			if (arguments.length >= 2) return body(a, b);
			return function(self) {
				return body(self, a);
			};
		};
		case 3: return function(a, b, c) {
			if (arguments.length >= 3) return body(a, b, c);
			return function(self) {
				return body(self, a, b);
			};
		};
		default: return function() {
			if (arguments.length >= arity) return body.apply(this, arguments);
			const args = arguments;
			return function(self) {
				return body(self, ...args);
			};
		};
	}
};
/**
* Returns its input argument unchanged.
*
* **When to use**
*
* Use to return a value unchanged where a function is required.
*
* **Example** (Returning the same value)
*
* ```ts import.meta.vitest
* import { identity } from "effect"
*
* identity(5) // => 5
* ```
*
* @stability stable
* @category combinators
* @since 2.0.0
*/
const identity = (a) => a;
/**
* Creates a zero-argument function that always returns the provided value.
*
* **When to use**
*
* Use when you need a thunk or callback that returns the same value on every
* invocation.
*
* **Example** (Creating a constant thunk)
*
* ```ts import.meta.vitest
* import { Function } from "effect"
*
* const constNull = Function.constant(null)
*
* constNull() // => null
* constNull() // => null
* ```
*
* @stability stable
* @category constructors
* @since 2.0.0
*/
const constant = (value) => () => value;
/**
* Returns `true` when called.
*
* **When to use**
*
* Use when you need a thunk that returns `true` on every invocation.
*
* **Example** (Returning true from a thunk)
*
* ```ts import.meta.vitest
* import { Function } from "effect"
*
* Function.constTrue() // => true
* ```
*
* @stability stable
* @category constants
* @since 2.0.0
*/
const constTrue = /*#__PURE__*/ constant(true);
/**
* Returns `false` when called.
*
* **When to use**
*
* Use when you need a thunk that returns `false` on every invocation.
*
* **Example** (Returning false from a thunk)
*
* ```ts import.meta.vitest
* import { Function } from "effect"
*
* Function.constFalse() // => false
* ```
*
* @stability stable
* @category constants
* @since 2.0.0
*/
const constFalse = /*#__PURE__*/ constant(false);
/**
* Returns `undefined` when called.
*
* **When to use**
*
* Use when you need a thunk that returns `undefined` on every invocation.
*
* **Example** (Returning undefined from a thunk)
*
* ```ts import.meta.vitest
* import { Function } from "effect"
*
* Function.constUndefined() // => undefined
* ```
*
* @stability stable
* @category constants
* @since 2.0.0
*/
const constUndefined = /*#__PURE__*/ constant(void 0);
/**
* Returns no meaningful value when called.
*
* **When to use**
*
* Use when you need a thunk that is called only for its effect and has no
* meaningful return value.
*
* **Example** (Returning void from a thunk)
*
* ```ts import.meta.vitest
* import { Function } from "effect"
*
* Function.constVoid() // => undefined
* ```
*
* @stability stable
* @category constants
* @since 2.0.0
*/
const constVoid = constUndefined;
/**
* Creates a memoized function whose input is an object, caching results by
* object identity.
*
* **When to use**
*
* Use to reuse the result of a synchronous computation whose output is stable
* for a given object reference.
*
* **Details**
*
* Each memoized wrapper owns a private `WeakMap` keyed by object identity.
*
* **Gotchas**
*
* `undefined` is reserved to represent a cache miss and is therefore not
* supported as a return value.
*
* Structurally equal objects do not share cache entries. If the same object is
* mutated after its first call, later calls still return the cached result for
* that reference.
*
* @stability stable
* @category caching
* @since 4.0.0
*/
function memoize(f) {
	const cache = /* @__PURE__ */ new WeakMap();
	return (a) => {
		const cached = cache.get(a);
		if (cached !== void 0) return cached;
		const result = f(a);
		cache.set(a, result);
		return result;
	};
}
/**
* Creates a memoized idempotent object transformation that caches both inputs
* and their outputs by object identity.
*
* **When to use**
*
* Use when an object transformation is idempotent and its output can be safely
* reused as a fixed point.
*
* **Details**
*
* After computing an input, the returned function caches both the input and
* the output. Calling it with either reference returns the output without
* invoking the supplied function again.
*
* **Gotchas**
*
* The returned function treats each computed output as a fixed point. If
* applying the supplied function to an output would produce an observably
* different value, this memoization changes that behavior.
*
* @see {@link memoize} for memoizing functions without an idempotence requirement
* @stability stable
* @category caching
* @since 4.0.0
*/
function memoizeIdempotent(f) {
	const cache = /* @__PURE__ */ new WeakMap();
	return (a) => {
		const cached = cache.get(a);
		if (cached !== void 0) return cached;
		const result = f(a);
		cache.set(a, result);
		if (result !== a) cache.set(result, result);
		return result;
	};
}
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/internal/equal.js
const errorSiteKeys = [
	"line",
	"column",
	"sourceURL",
	"originalLine",
	"originalColumn"
];
const ownKeys = (obj) => {
	const names = Object.getOwnPropertyNames(obj);
	const syms = Object.getOwnPropertySymbols(obj);
	return syms.length > 0 ? [...names, ...syms] : names;
};
/** @internal */
const getAllObjectKeys = (obj) => {
	const own = ownKeys(obj);
	const proto = Object.getPrototypeOf(obj);
	if (proto === Object.prototype || proto === null) return own;
	const keys = new Set(own);
	if (obj instanceof Error) {
		keys.delete("stack");
		for (const key of errorSiteKeys) if (!Object.prototype.propertyIsEnumerable.call(obj, key)) keys.delete(key);
	}
	let current = proto;
	while (current !== null && current !== Object.prototype) {
		for (const key of ownKeys(current)) keys.add(key);
		current = Object.getPrototypeOf(current);
	}
	if (typeof obj.constructor === "function" && proto === obj.constructor.prototype) keys.delete("constructor");
	return keys;
};
/** @internal */
const byReferenceInstances = /*#__PURE__*/ new WeakSet();
/** @internal */
const objectKind = (u) => Array.isArray(u) ? 5 : ArrayBuffer.isView(u) ? u instanceof DataView ? 7 : 6 : Object.getPrototypeOf(u) === Object.prototype ? 0 : u instanceof Date ? 1 : u instanceof RegExp ? 2 : u instanceof Map ? 3 : u instanceof Set ? 4 : u instanceof ArrayBuffer ? 8 : typeof SharedArrayBuffer !== "undefined" && u instanceof SharedArrayBuffer ? 9 : 0;
/**
* Returns `undefined` for detached buffers, which can no longer be read.
*
* @internal
*/
const toBytes = (u, kind) => {
	try {
		return kind === 7 ? new Uint8Array(u.buffer, u.byteOffset, u.byteLength) : new Uint8Array(u);
	} catch {
		return;
	}
};
/**
* Back-edge count used to avoid caching entry-point-dependent hashes and
* comparisons.
*
* @internal
*/
let backEdges = 0;
/** @internal */
const addBackEdge = () => {
	backEdges++;
};
/** @internal */
const hashCache = /*#__PURE__*/ new WeakMap();
/** @internal */
const mix = (h) => {
	h ^= h >>> 16;
	h = Math.imul(h, 0x85ebca6b);
	h ^= h >>> 13;
	h = Math.imul(h, 0xc2b2ae35);
	return h ^ h >>> 16;
};
/**
* Data-first `Hash.combine` used by `Hash.ts` and runtime data types so
* hashing does not pull in `Function.dual`.
*
* @internal
*/
const combine$1 = (self, b) => mix(Math.imul(self, 0x9e3779b1) + Math.imul(b, 0x85ebca6b));
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/internal/predicate.js
/**
* Data-first `Predicate.hasProperty`.
*
* The guards of the runtime data types call this directly, so bundles that only
* run an effect do not carry `Function.dual` for the curried form.
*
* @internal
*/
const hasProperty$1 = (self, property) => (typeof self === "object" && self !== null || typeof self === "function") && property in self;
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/Hash.js
/**
* Computes Effect hash values and defines the interface for objects that want
* to provide their own hash implementation. Hashes are small numeric
* fingerprints used by Effect data structures to bucket values quickly; they
* are not cryptographic digests and they are not proof that two values are
* equal. The module also includes helpers for primitive, structure, array, and
* reference-based hashes, plus functions for combining and optimizing numeric
* hash values.
*
* @stability stable
* @since 2.0.0
*/
/**
* Defines the unique identifier used to identify objects that implement the Hash interface.
*
* **When to use**
*
* Use as the computed property key for the method that supplies a custom hash
* value on a `Hash` implementor.
*
* @see {@link Hash} for the interface implemented with this symbol
* @see {@link isHash} for checking whether a value implements `Hash`
* @see {@link hash} for computing hash values
*
* @stability stable
* @category symbols
* @since 2.0.0
*/
const symbol$1 = "~effect/Hash";
/**
* Computes a hash value for any given value.
*
* **When to use**
*
* Use to compute an Effect hash for primitives, collections, and hashable
* objects.
*
* **Details**
*
* This function can hash primitives (numbers, strings, booleans, etc.) as well as
* objects, arrays, and other complex data structures. It automatically handles
* different types and provides a consistent hash value for equivalent inputs.
*
* **Gotchas**
*
* Objects being hashed must be treated as immutable after their first hash
* computation. Hash results are cached, so mutating an object after hashing will
* lead to stale cached values and broken hash-based operations. For mutable
* objects, implement a custom `Hash` interface that hashes the object reference
* rather than its content.
*
* **Example** (Hashing different values)
*
* ```ts import.meta.vitest
* import { Hash } from "effect"
*
* Hash.hash(42) === Hash.hash(42) // => true
* Hash.hash("hello") === Hash.hash("hello") // => true
* Hash.hash([1, 2, 3]) === Hash.hash([1, 2, 3]) // => true
* ```
*
* @stability stable
* @category hashing
* @since 2.0.0
*/
const hash = (self) => {
	switch (typeof self) {
		case "number": return number$1(self);
		case "bigint": return string$1(self.toString(10));
		case "string": return string$1(self);
		case "function":
		case "object": {
			if (self === null) break;
			const kind = objectKind(self);
			if (kind === 1) {
				if (Number.isNaN(self.getTime())) return string$1("Invalid Date");
				return string$1(self.toISOString());
			} else if (kind === 2) return string$1(self.toString());
			else {
				if (byReferenceInstances.has(self)) return random$1(self);
				const cached = hashCache.get(self);
				if (cached !== void 0) return cached;
				if (visitedObjects.has(self)) {
					addBackEdge();
					return string$1("[Circular]");
				}
				visitedObjects.add(self);
				const seen = backEdges;
				let h;
				try {
					if (isHash(self)) h = self[symbol$1]();
					else if (typeof self === "function") h = random$1(self);
					else if (kind >= 7) {
						const bytes = toBytes(self, kind);
						h = bytes === void 0 ? random$1(self) : hashIndexed(bytes);
					} else if (kind >= 5) h = hashIndexed(self);
					else if (kind === 3) h = hashUnordered(mapSeed, self, hashMapEntry);
					else if (kind === 4) h = hashUnordered(setSeed, self, hashSetElement);
					else h = structure(self);
				} finally {
					visitedObjects.delete(self);
				}
				if (seen === backEdges) hashCache.set(self, h);
				return h;
			}
		}
	}
	return optimize(mix(string$1(String(self))));
};
/**
* Generates a random hash value for an object and caches it.
*
* **When to use**
*
* Use to hash an object by reference identity instead of structural content.
*
* **Details**
*
* This function creates a random hash value for objects that don't have their own
* hash implementation. The hash value is cached using a WeakMap, so the same object
* will always return the same hash value during its lifetime.
*
* **Example** (Hashing objects by reference)
*
* ```ts import.meta.vitest
* import { Hash } from "effect"
*
* const obj1 = { a: 1 }
* const obj2 = { a: 1 }
*
* Hash.random(obj1) === Hash.random(obj1) // => true
*
* typeof Hash.random(obj2) // => "number"
* ```
*
* @stability stable
* @category hashing
* @since 2.0.0
*/
const random$1 = (self) => {
	let h = randomHashCache.get(self);
	if (h === void 0) randomHashCache.set(self, h = optimize(Math.random() * 4294967296 | 0));
	return h;
};
/**
* Combines two hash values into a single hash value.
*
* **When to use**
*
* Use to build a hash for a composite value by folding together hash values for
* its parts.
*
* **Details**
*
* Supports direct and pipeable usage. Argument order affects the result.
*
* **Example** (Combining hash values)
*
* ```ts import.meta.vitest
* import { Hash, pipe } from "effect"
*
* const hash1 = Hash.hash("hello")
* const hash2 = Hash.hash("world")
*
* const combined = Hash.combine(hash2)(hash1)
* combined === pipe(hash1, Hash.combine(hash2)) // => true
* ```
*
* @see {@link hash} for computing hash values from arbitrary inputs
* @see {@link structureKeys} for hashing selected object fields without manual combination
*
* @stability stable
* @category hashing
* @since 2.0.0
*/
const combine = /*#__PURE__*/ dual(2, combine$1);
/**
* Applies bit manipulation techniques to optimize a hash value.
*
* **When to use**
*
* Use to improve the bit distribution of a raw numeric hash value.
*
* **Details**
*
* This function takes a hash value and applies bitwise operations to improve
* the distribution of hash values, reducing the likelihood of collisions.
*
* **Example** (Optimizing a hash value)
*
* ```ts import.meta.vitest
* import { Hash } from "effect"
*
* Hash.optimize(1234567890) // => 160826066
* ```
*
* @stability stable
* @category hashing
* @since 2.0.0
*/
const optimize = (n) => n & 0xbfffffff | n >>> 1 & 0x40000000;
/**
* Checks whether a value implements the Hash interface.
*
* **When to use**
*
* Use to detect whether an unknown value provides a custom hash implementation.
*
* **Details**
*
* This function determines whether a given value has a function under the Hash
* symbol, indicating that it can provide its own hash value implementation.
* Data that merely carries the key, such as parsed JSON, is hashed as data.
*
* **Example** (Checking for Hash support)
*
* ```ts import.meta.vitest
* import { Hash } from "effect"
*
* class MyHashable implements Hash.Hash {
*   [Hash.symbol]() {
*     return 42
*   }
* }
*
* Hash.isHash(new MyHashable()) // => true
* Hash.isHash({}) // => false
* Hash.isHash("string") // => false
* ```
*
* @stability stable
* @category guards
* @since 2.0.0
*/
const isHash = (u) => hasProperty$1(u, "~effect/Hash") && typeof u["~effect/Hash"] === "function";
const float64 = /*#__PURE__*/ new DataView(/*#__PURE__*/ new ArrayBuffer(8));
/**
* Computes a hash value for a number.
*
* **When to use**
*
* Use to hash a JavaScript number with Effect's numeric hash semantics.
*
* **Details**
*
* Int32 values hash to themselves. Other numbers hash from their IEEE-754 bits,
* with a canonical representation for `NaN`.
*
* **Example** (Hashing numbers)
*
* ```ts import.meta.vitest
* import { Hash } from "effect"
*
* Number.isInteger(Hash.number(42)) // => true
* Number.isInteger(Hash.number(3.14)) // => true
* Hash.number(NaN) === Hash.number(NaN) // => true
* Hash.number(Infinity) === Hash.number(Infinity) // => true
* Hash.number(100) === Hash.number(100) // => true
* ```
*
* @stability stable
* @category hashing
* @since 2.0.0
*/
const number$1 = (n) => {
	const h = n | 0;
	if (h === n) return optimize(h);
	float64.setFloat64(0, n !== n ? NaN : n);
	return optimize(combine$1(float64.getInt32(0), float64.getInt32(4)));
};
/**
* Computes a hash value for a string using the djb2 algorithm.
*
* **When to use**
*
* Use when you need a string field to contribute to a custom structural hash
* implementation.
*
* **Details**
*
* This function implements a variation of the djb2 hash algorithm, which is
* known for its good distribution properties and speed. It processes each
* character of the string to produce a consistent hash value.
*
* **Example** (Hashing strings)
*
* ```ts import.meta.vitest
* import { Hash } from "effect"
*
* Hash.string("hello") // => 181380007
* Hash.string("world") // => 164394279
* Hash.string("") // => 5381
* Hash.string("test") === Hash.string("test") // => true
* ```
*
* @stability stable
* @category hashing
* @since 2.0.0
*/
const string$1 = (str) => {
	let h = 5381, i = str.length;
	while (i) h = h * 33 ^ str.charCodeAt(--i);
	return optimize(h);
};
/**
* Computes a hash value for an object using only the specified keys.
*
* **When to use**
*
* Use to hash an object by a selected set of property keys.
*
* **Details**
*
* This function allows you to hash an object by considering only specific keys,
* which is useful when you want to create a hash based on a subset of an object's
* properties.
*
* **Example** (Hashing selected object keys)
*
* ```ts import.meta.vitest
* import { Hash } from "effect"
*
* const person = { name: "John", age: 30, city: "New York" }
*
* const hash1 = Hash.structureKeys(person, ["name", "age"])
* const hash2 = Hash.structureKeys(person, ["name", "city"])
*
* hash1 // => -731887653
* hash2 // => 148523102
*
* const person2 = { name: "John", age: 30, city: "Boston" }
* const hash3 = Hash.structureKeys(person2, ["name", "age"])
* hash1 === hash3 // => true
* ```
*
* @stability stable
* @category hashing
* @since 2.0.0
*/
const structureKeys = (o, keys) => hashUnordered(12289, keys, (key) => combine$1(hash(key), hash(o[key])));
/**
* Computes a structural hash for an object using Effect's object key collection.
*
* **When to use**
*
* Use to hash an object from all structural keys collected by Effect.
*
* **Details**
*
* The hash is based on the object's structural keys and their values, including
* symbol keys and relevant prototype keys for non-plain objects.
*
* **Example** (Hashing object structures)
*
* ```ts import.meta.vitest
* import { Hash } from "effect"
*
* const obj1 = { name: "John", age: 30 }
* const obj2 = { name: "Jane", age: 25 }
* const obj3 = { name: "John", age: 30 }
*
* Hash.structure(obj1) // => -731887653
* Hash.structure(obj2) // => -222100417
* Hash.structure(obj3) // => -731887653
* Hash.structure(obj1) === Hash.structure(obj3) // => true
* ```
*
* @stability stable
* @category hashing
* @since 2.0.0
*/
const structure = (o) => structureKeys(o, getAllObjectKeys(o));
const hashUnordered = (seed, iter, f) => {
	let h = seed;
	for (const element of iter) h ^= f(element);
	return optimize(h);
};
/**
* Computes a hash value for an iterable by hashing all of its elements.
*
* **When to use**
*
* Use to hash the values yielded by an iterable with Effect hash semantics.
*
* **Details**
*
* Folds element hashes with {@link combine}, so order and length affect the
* result.
*
* **Gotchas**
*
* A hash is not an equality proof. Distinct inputs can still share a hash.
*
* **Example** (Hashing arrays)
*
* ```ts import.meta.vitest
* import { Hash } from "effect"
*
* const arr1 = [1, 2, 3]
* const arr2 = [1, 2, 3]
* const arr3 = [3, 2, 1]
*
* Hash.array(arr1) === Hash.array(arr2) // => true
* Hash.array(arr1) === Hash.array(arr3) // => false
* ```
*
* @see {@link hash} for the general-purpose hash dispatcher
*
* @stability stable
* @category hashing
* @since 2.0.0
*/
const array = (arr) => {
	let h = 6151;
	for (const element of arr) h = combine$1(h, hash(element));
	return optimize(h);
};
const hashIndexed = (arr) => {
	let h = 6151;
	for (let i = 0; i < arr.length; i++) h = combine$1(h, hash(arr[i]));
	return optimize(h);
};
const mapSeed = /*#__PURE__*/ string$1("Map");
const setSeed = /*#__PURE__*/ string$1("Set");
const hashMapEntry = ([k, v]) => combine$1(hash(k), hash(v));
const hashSetElement = (element) => combine$1(setSeed, hash(element));
const randomHashCache = /*#__PURE__*/ new WeakMap();
const visitedObjects = /*#__PURE__*/ new WeakSet();
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/Equal.js
/**
* Defines the unique string identifier for the `Equal` interface.
*
* **When to use**
*
* Use when you implement custom equality and need the computed property key for
* the equality method.
*
* **Details**
*
* This is a pure constant with no allocation or side effects.
*
* **Example** (Implementing Equal on a class)
*
* ```ts import.meta.vitest
* import { Equal, Hash } from "effect"
*
* class UserId implements Equal.Equal {
*   constructor(readonly id: string) {}
*
*   [Equal.symbol](that: Equal.Equal): boolean {
*     return that instanceof UserId && this.id === that.id
*   }
*
*   [Hash.symbol](): number {
*     return Hash.string(this.id)
*   }
* }
*
* Equal.equals(new UserId("1"), new UserId("1")) // => true
* Equal.equals(new UserId("1"), new UserId("2")) // => false
* ```
*
* @see {@link Equal} — the interface that uses this symbol
* @see {@link isEqual} — type guard for `Equal` implementors
* @stability stable
* @category symbols
* @since 2.0.0
*/
const symbol = "~effect/Equal";
function equals$1() {
	if (arguments.length === 1) return (self) => compareBoth(self, arguments[0]);
	return compareBoth(arguments[0], arguments[1]);
}
function compareBoth(self, that) {
	if (self == null || that == null) return self === that;
	const selfType = typeof self;
	if (selfType !== "object" && selfType !== "function") return self === that || self !== self && that !== that;
	if (self === that) {
		if (pathLeft.length > 0 && !hashCache.has(self)) hash(self);
		return true;
	}
	if (selfType !== typeof that || byReferenceInstances.has(self) || byReferenceInstances.has(that)) return false;
	return compareObjects(self, that);
}
function compareObjects(self, that) {
	const depth = pathLeft.length;
	const prev = seen.get(self);
	if (prev === that) return true;
	let known;
	if (!depth || prev !== void 0) {
		known = results.get(self);
		const cached = known?.get(that);
		if (cached !== void 0) return cached;
	}
	let revisited = false;
	for (let i = depth; i-- > 0;) {
		const sameLeft = pathLeft[i] === self;
		if (sameLeft || pathRight[i] === that) {
			addBackEdge();
			if (sameLeft && pathRight[i] === that) return true;
			revisited = true;
		}
	}
	if (revisited && hash(self) !== hash(that)) return false;
	const seenBack = backEdges;
	pathLeft.push(self);
	pathRight.push(that);
	let result;
	try {
		result = compareStructure(self, that);
	} finally {
		pathLeft.pop();
		pathRight.pop();
		if (!depth) seen.clear();
	}
	if (seenBack !== backEdges) return result && hash(self) === hash(that);
	if (depth && prev === void 0) {
		if (result) seen.set(self, that);
	} else {
		if (!known) results.set(self, known = /* @__PURE__ */ new WeakMap());
		known.set(that, result);
	}
	return result;
}
const pathLeft = [];
const pathRight = [];
const seen = /*#__PURE__*/ new Map();
const results = /*#__PURE__*/ new WeakMap();
function compareStructure(self, that) {
	const selfHash = hashCache.get(self);
	if (selfHash !== void 0 && selfHash !== (hashCache.get(that) ?? selfHash)) return false;
	const kind = objectKind(self);
	if (kind === 1 || kind === 2) {
		if (objectKind(that) !== kind) return false;
		if (kind === 2) return self.toString() === that.toString();
		if (hash(self) !== hash(that)) return false;
		const a = self.getTime();
		const b = that.getTime();
		return a === b || a !== a && b !== b;
	}
	const bothEquals = isEqual(self);
	if (bothEquals !== isEqual(that) || typeof self === "function" && !bothEquals) return false;
	if ((bothEquals || isHash(self) || isHash(that)) && hash(self) !== hash(that)) return false;
	if (bothEquals) return self[symbol](that);
	if (kind !== objectKind(that)) return false;
	if (kind >= 7) {
		const selfBytes = toBytes(self, kind);
		const thatBytes = toBytes(that, kind);
		return selfBytes !== void 0 && thatBytes !== void 0 && compareTypedArrays(selfBytes, thatBytes);
	} else if (kind === 5) return compareArrays(self, that);
	else if (kind === 6) return self.byteLength === that.byteLength && compareTypedArrays(self, that);
	else if (kind === 3) return self.size === that.size && compareHashed(self, that, entryHash, equalEntries);
	else if (kind === 4) return self.size === that.size && compareHashed(self, that, hash, compareBoth);
	return compareRecords(self, that);
}
function compareArrays(self, that) {
	if (self.length !== that.length) return false;
	for (let i = 0; i < self.length; i++) if (!compareBoth(self[i], that[i])) return false;
	return true;
}
function compareTypedArrays(self, that) {
	if (self.length !== that.length) return false;
	for (let i = 0; i < self.length; i++) if (self[i] !== that[i]) return false;
	return true;
}
function compareRecords(self, that) {
	const selfKeys = getAllObjectKeys(self);
	const thatKeys = getAllObjectKeys(that);
	const thatIsSet = thatKeys instanceof Set;
	if ((selfKeys instanceof Set ? selfKeys.size : selfKeys.length) !== (thatIsSet ? thatKeys.size : thatKeys.length)) return false;
	for (const key of selfKeys) if (!(thatIsSet ? thatKeys.has(key) : Object.hasOwn(that, key)) || !compareBoth(self[key], that[key])) return false;
	return true;
}
function compareHashed(self, that, hashOf, equivalent) {
	const groups = /* @__PURE__ */ new Map();
	let remaining = 0;
	for (const item of that) {
		const h = hashOf(item);
		const group = groups.get(h);
		if (group) group.push(item);
		else groups.set(h, [item]);
		remaining++;
	}
	outer: for (const item of self) {
		const group = groups.get(hashOf(item));
		if (group) {
			for (let i = 0; i < group.length; i++) if (equivalent(item, group[i])) {
				group[i] = group[group.length - 1];
				group.pop();
				remaining--;
				continue outer;
			}
		}
		return false;
	}
	return remaining === 0;
}
const entryHash = (entry) => hash(entry[0]);
const equalEntries = (self, that) => compareBoth(self[0], that[0]) && compareBoth(self[1], that[1]);
/**
* Checks whether a value implements the {@link Equal} interface.
*
* **When to use**
*
* Use when you need generic utility code to distinguish `Equal` implementors
* from plain values before calling `[Equal.symbol]` directly.
*
* **Details**
*
* - Pure function, no side effects.
* - Returns `true` if and only if `u` has a function keyed by {@link symbol}.
*   Data that merely carries the key, such as parsed JSON, is not `Equal`.
* - Acts as a TypeScript type guard, narrowing the input to {@link Equal}.
*
* **Example** (Checking Equal values)
*
* ```ts import.meta.vitest
* import { Equal, Hash } from "effect"
*
* class Token implements Equal.Equal {
*   constructor(readonly value: string) {}
*   [Equal.symbol](that: Equal.Equal): boolean {
*     return that instanceof Token && this.value === that.value
*   }
*   [Hash.symbol](): number {
*     return Hash.string(this.value)
*   }
* }
*
* Equal.isEqual(new Token("abc")) // => true
* Equal.isEqual({ x: 1 }) // => false
* Equal.isEqual(42) // => false
* ```
*
* @see {@link Equal} — the interface being checked
* @see {@link symbol} — the property key that signals `Equal` support
* @stability stable
* @category guards
* @since 2.0.0
*/
const isEqual = (u) => hasProperty$1(u, "~effect/Equal") && typeof u["~effect/Equal"] === "function";
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/internal/record.js
/**
* Lists own enumerable string and symbol keys without reading property values.
* Use this when discovering struct fields; explicitly selected fields are read
* independently of their enumerability.
*
* @internal
*/
function ownEnumerableKeys(self) {
	const keys = Object.keys(self);
	for (const key of Object.getOwnPropertySymbols(self)) if (Object.prototype.propertyIsEnumerable.call(self, key)) keys.push(key);
	return keys;
}
/** @internal */
function assignProperty(self, key, value) {
	if (key === "__proto__") Object.defineProperty(self, key, {
		value,
		writable: true,
		enumerable: true,
		configurable: true
	});
	else self[key] = value;
}
/** @internal */
function assignProperties(self, source) {
	if (!Object.hasOwn(source, "__proto__")) {
		Object.assign(self, source);
		return;
	}
	for (const key of ownEnumerableKeys(source)) assignProperty(self, key, source[key]);
}
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/Predicate.js
/**
* Defines runtime checks for values.
*
* A `Predicate<A>` returns `true` or `false` for an `A`. A
* `Refinement<A, B>` is a predicate that also narrows the TypeScript type when
* it succeeds. This module includes guards for common JavaScript values,
* property and tag checks, tuple and struct checks, boolean combinators, and
* helpers for composing predicates and refinements.
*
* @stability stable
* @since 2.0.0
*/
/**
* Checks whether a value is a `string`.
*
* **When to use**
*
* Use when you need a `Predicate` guard to narrow an `unknown` value to a
* string.
*
* **Details**
*
* Uses `typeof input === "string"`.
*
* **Example** (Guarding strings)
*
* ```ts import.meta.vitest
* import { Predicate } from "effect"
*
* const data: unknown = "hi"
*
* if (Predicate.isString(data)) {
*   data.toUpperCase() // => "HI"
* }
* ```
*
* @see {@link isNumber}
* @see {@link isBoolean}
* @see {@link Refinement}
* @stability stable
* @category guards
* @since 2.0.0
*/
function isString$1(input) {
	return typeof input === "string";
}
/**
* Checks whether a value is a `number`.
*
* **When to use**
*
* Use when you need a `Predicate` guard to narrow an `unknown` value to a
* number.
*
* **Details**
*
* Uses `typeof input === "number"` and does not exclude `NaN` or `Infinity`.
*
* **Example** (Guarding numbers)
*
* ```ts import.meta.vitest
* import { Predicate } from "effect"
*
* const data: unknown = 42
*
* if (Predicate.isNumber(data)) {
*   data + 1 // => 43
* }
* ```
*
* @see {@link isBigInt}
* @see {@link isString}
* @stability stable
* @category guards
* @since 2.0.0
*/
function isNumber(input) {
	return typeof input === "number";
}
/**
* Checks whether a value is a `boolean`.
*
* **When to use**
*
* Use when you need a `Predicate` guard to narrow an `unknown` value to a
* boolean.
*
* **Details**
*
* Uses `typeof input === "boolean"`.
*
* **Example** (Guarding booleans)
*
* ```ts import.meta.vitest
* import { Predicate } from "effect"
*
* const data: unknown = true
*
* if (Predicate.isBoolean(data)) {
*   data ? "yes" : "no" // => "yes"
* }
* ```
*
* @see {@link isString}
* @see {@link isNumber}
* @stability stable
* @category guards
* @since 2.0.0
*/
function isBoolean(input) {
	return typeof input === "boolean";
}
/**
* Checks whether a value is a `function`.
*
* **When to use**
*
* Use when you need a `Predicate` guard to narrow an `unknown` value to a
* callable function.
*
* **Details**
*
* Uses `typeof input === "function"`.
*
* **Example** (Guarding functions)
*
* ```ts import.meta.vitest
* import { Predicate } from "effect"
*
* const data: unknown = () => 1
*
* if (Predicate.isFunction(data)) {
*   data() // => 1
* }
* ```
*
* @see {@link isObjectKeyword}
* @stability stable
* @category guards
* @since 2.0.0
*/
function isFunction(input) {
	return typeof input === "function";
}
/**
* Checks whether a value is not `null` and not `undefined`.
*
* **When to use**
*
* Use when you need a `Predicate` refinement that filters out nullish values
* but keeps other falsy ones.
*
* **Details**
*
* Uses `input != null`.
*
* **Example** (Filtering non-nullish values)
*
* ```ts import.meta.vitest
* import { Predicate } from "effect"
*
* const values = [0, null, "", undefined]
* const present = values.filter(Predicate.isNotNullish) // => [0, ""]
* ```
*
* @see {@link isNullish}
* @see {@link isNotNull}
* @see {@link isNotUndefined}
* @stability stable
* @category guards
* @since 4.0.0
*/
function isNotNullish(input) {
	return input != null;
}
/**
* Type guard that always returns `true`.
*
* **When to use**
*
* Use when you need a `Predicate` that always accepts, e.g. as a placeholder.
*
* **Example** (Matching every value)
*
* ```ts import.meta.vitest
* import { Predicate } from "effect"
*
* Predicate.isUnknown(123) // => true
* ```
*
* @see {@link isNever}
* @stability stable
* @category guards
* @since 2.0.0
*/
function isUnknown(_) {
	return true;
}
/**
* Checks whether a value is an `object` in the JavaScript sense (objects, arrays, functions).
*
* **When to use**
*
* Use when you need a `Predicate` guard that accepts arrays and functions as
* well as objects.
*
* **Details**
*
* Returns `true` for arrays and functions, and `false` for `null`.
*
* **Example** (Checking object keywords)
*
* ```ts import.meta.vitest
* import { Predicate } from "effect"
*
* Predicate.isObjectKeyword(() => 1) // => true
* Predicate.isObjectKeyword(null) // => false
* ```
*
* @see {@link isObject}
* @see {@link isObjectOrArray}
* @stability stable
* @category guards
* @since 4.0.0
*/
function isObjectKeyword(input) {
	return typeof input === "object" && input !== null || isFunction(input);
}
/**
* Checks whether a value has a given property key.
*
* **When to use**
*
* Use when you need a `Predicate` guard for property access on `unknown`
* values with a simple structural object check.
*
* **Details**
*
* Uses the `in` operator and `isObjectKeyword`. This does not check property
* value types.
*
* **Example** (Guarding object properties)
*
* ```ts import.meta.vitest
* import { Predicate } from "effect"
*
* const hasName = Predicate.hasProperty("name")
* const data: unknown = { name: "Ada" }
*
* if (hasName(data)) {
*   data.name // => "Ada"
* }
* ```
*
* @see {@link isTagged}
* @see {@link isObjectKeyword}
* @stability stable
* @category guards
* @since 2.0.0
*/
const hasProperty = /*#__PURE__*/ dual(2, hasProperty$1);
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/Redactable.js
/**
* Defines the symbol used to identify objects that implement the {@link Redactable}
* protocol.
*
* **When to use**
*
* Use as the property key when implementing the `Redactable` protocol.
*
* **Details**
*
* Add a method under this key to make an object redactable. The method receives
* the current `Context` and must return the replacement value. The symbol is
* registered globally via `Symbol.for("~effect/Redactable")`, so it is
* identical across multiple copies of the library at runtime.
*
* **Example** (Masking an API key)
*
* ```ts import.meta.vitest
* import { Context, Redactable } from "effect"
*
* class ApiKey {
*   constructor(readonly raw: string) {}
*
*   [Redactable.symbolRedactable](_ctx: Context.Context<never>) {
*     return this.raw.slice(0, 4) + "..."
*   }
* }
*
* Redactable.redact(new ApiKey("secret-key")) // => "secr..."
* ```
*
* @see {@link Redactable} for the interface this symbol belongs to
* @see {@link isRedactable} to check whether a value has this symbol
* @stability stable
* @category symbols
* @since 3.10.0
*/
const symbolRedactable = /*#__PURE__*/ Symbol.for("~effect/Redactable");
/**
* Type guard that checks whether a value implements the {@link Redactable}
* interface.
*
* **When to use**
*
* Use to narrow an unknown value before calling redaction-specific helpers.
*
* @see {@link Redactable} for the interface being checked
* @see {@link redact} to apply redaction if the value is redactable
* @stability stable
* @category guards
* @since 3.10.0
*/
const isRedactable = (u) => hasProperty(u, symbolRedactable);
/**
* Returns a redacted value if it implements {@link Redactable}, otherwise returns it
* unchanged.
*
* **When to use**
*
* Use as the general-purpose entry point for redaction when the input may
* or may not implement the redaction protocol.
*
* **Details**
*
* This function calls {@link isRedactable} and, when it returns `true`,
* delegates to {@link getRedacted}.
*
* **Gotchas**
*
* Redaction is not recursive. Nested redactable values inside the returned
* object are not automatically redacted.
*
* @see {@link isRedactable} to check before redacting
* @see {@link getRedacted} for the lower-level variant for known redactables
* @stability stable
* @category destructors
* @since 3.10.0
*/
function redact$2(u) {
	if (isRedactable(u)) return getRedacted(u);
	return u;
}
/**
* Returns the result of calling `[symbolRedactable]` on a value that is
* already known to be {@link Redactable}.
*
* **When to use**
*
* Use when you need to read the redacted representation from a value already
* verified as `Redactable`.
*
* **Details**
*
* This function reads the current fiber's `Context` from the global fiber
* reference and passes it to the redaction method.
*
* **Gotchas**
*
* If no fiber is active, an empty `Context` is passed to the redaction method.
*
* @see {@link redact} for the higher-level variant that handles non-redactable values
* @see {@link isRedactable} for the type guard to verify before calling this
* @stability stable
* @category destructors
* @since 4.0.0
*/
function getRedacted(redactable) {
	return redactable[symbolRedactable](globalThis["~effect/Fiber/currentFiber"]?.context ?? emptyContext$1);
}
/** @internal */
const currentFiberTypeId = "~effect/Fiber/currentFiber";
const emptyMap = /*#__PURE__*/ new Map();
const emptyContext$1 = {
	"~effect/Context": {},
	base: emptyMap,
	depth: 0,
	mapUnsafe: emptyMap,
	pipe() {
		return pipeArguments(this, arguments);
	}
};
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/Formatter.js
/**
* Formats JavaScript values into readable strings.
*
* `format` is intended for logs, diagnostics, and error messages. It handles
* primitives, objects, arrays, dates, regular expressions, maps, sets, class
* instances, errors, circular references, and redactable values. `formatJson`
* wraps JSON formatting with redaction and circular-reference handling, and the
* module also includes helpers for property keys, paths, and dates.
*
* @stability stable
* @since 4.0.0
*/
/**
* Converts any JavaScript value into a human-readable string.
*
* **When to use**
*
* Use when you need to format arbitrary JavaScript values for debugging,
* logging, or error messages.
*
* **Details**
*
* - Output is **not** valid JSON; use {@link formatJson} when you need
*   parseable JSON.
* - Handles `BigInt`, `Symbol`, `Set`, `Map`, `Date`, `RegExp`, and class
*   instances that `JSON.stringify` cannot represent.
* - Circular references are shown as `"[Circular]"` instead of throwing.
* - Failures while inspecting a value are rendered as diagnostic placeholders instead of throwing.
* - Primitives: stringified naturally (`null`, `undefined`, `123`, `true`).
*   Strings are JSON-quoted.
* - Objects with a custom `toString` (not `Object.prototype.toString`):
*   `toString()` is called unless `ignoreToString` is `true`.
* - Errors with a `cause`: formatted as `"<message> (cause: <cause>)"`.
* - Iterables (`Set`, `Map`, etc.): formatted as
*   `ClassName([...elements])`.
* - Class instances: wrapped as `ClassName({...})`.
* - When listing object properties, includes own string and symbol keys,
*   including non-enumerable ones. Inherited properties are not listed.
* - `Redactable` values are automatically redacted.
* - Arrays/objects with 0–1 entries are inline; larger ones are
*   pretty-printed when `space` is set.
* - `space` — indentation unit (number of spaces, or a string like
*   `"\t"`). Defaults to `0` (compact).
* - `ignoreToString` — skip calling `toString()`. Defaults to `false`.
*
* **Example** (Formatting compact output)
*
* ```ts import.meta.vitest
* import { Formatter } from "effect"
*
* Formatter.format({ a: 1, b: [2, 3] }) // => "{\"a\":1,\"b\":[2,3]}"
* ```
*
* **Example** (Pretty-printed output)
*
* ```ts import.meta.vitest
* import { Formatter } from "effect"
*
* const output = Formatter.format({ a: 1, b: [2, 3] }, { space: 2 })
* output // => "{\n  \"a\": 1,\n  \"b\": [\n    2,\n    3\n  ]\n}"
* ```
*
* **Example** (Handling circular references)
*
* ```ts import.meta.vitest
* import { Formatter } from "effect"
*
* const obj: any = { name: "loop" }
* obj.self = obj
* Formatter.format(obj) // => "{\"name\":\"loop\",\"self\":[Circular]}"
* ```
*
* @see {@link formatJson}
* @see {@link Formatter}
* @stability stable
* @category formatting
* @since 2.0.0
*/
function format$1(input, options) {
	const space = options?.space ?? 0;
	const ancestors = /* @__PURE__ */ new WeakSet();
	const gap = !space ? "" : typeof space === "number" ? " ".repeat(space) : space;
	const ind = (d) => gap.repeat(d);
	const wrap = (v, body) => {
		const ctor = v?.constructor;
		return ctor && ctor !== Object.prototype.constructor && ctor.name ? `${ctor.name}(${body})` : body;
	};
	const ownKeys = (o) => {
		try {
			return Reflect.ownKeys(o);
		} catch {
			return ["[ownKeys threw]"];
		}
	};
	function recur(v, d = 0) {
		try {
			return recurUnsafe(v, d);
		} catch {
			if (typeof v === "object" && v !== null || typeof v === "function") ancestors.delete(v);
			return "[inspection threw]";
		}
	}
	function recurUnsafe(v, d = 0) {
		if (typeof v === "string") return JSON.stringify(v);
		if (typeof v === "number" || v == null || typeof v === "boolean" || typeof v === "symbol") return String(v);
		if (typeof v === "bigint") return String(v) + "n";
		if (typeof v === "object" || typeof v === "function") {
			if (ancestors.has(v)) return CIRCULAR;
			ancestors.add(v);
			let output;
			if (symbolRedactable in v) output = recur(getRedacted(v), d);
			else if (Array.isArray(v)) output = !gap || v.length <= 1 ? `[${v.map((x) => recur(x, d)).join(",")}]` : `[\n${ind(d + 1)}${v.map((x) => recur(x, d + 1)).join(",\n" + ind(d + 1))}\n${ind(d)}]`;
			else if (v instanceof Date) output = formatDate(v);
			else if (!options?.ignoreToString && hasProperty$1(v, "toString") && typeof v["toString"] === "function" && v["toString"] !== Object.prototype.toString && v["toString"] !== Array.prototype.toString) {
				const s = safeToString(v);
				output = v instanceof Error && v.cause !== void 0 ? `${s} (cause: ${recur(v.cause, d)})` : s;
			} else if (Symbol.iterator in v) output = `${v.constructor.name}(${recur(Array.from(v), d)})`;
			else {
				const keys = ownKeys(v);
				if (!gap || keys.length <= 1) {
					const body = `{${keys.map((k) => `${formatPropertyKey(k)}:${recur(safeGet(v, k), d)}`).join(",")}}`;
					output = wrap(v, body);
				} else {
					const body = `{\n${keys.map((k) => `${ind(d + 1)}${formatPropertyKey(k)}: ${recur(safeGet(v, k), d + 1)}`).join(",\n")}\n${ind(d)}}`;
					output = wrap(v, body);
				}
			}
			ancestors.delete(v);
			return output;
		}
		return String(v);
	}
	return recur(input, 0);
}
const CIRCULAR = "[Circular]";
/**
* @internal
*/
function formatPropertyKey(name) {
	return typeof name === "string" ? JSON.stringify(name) : String(name);
}
/**
* Formats a `Date` as an ISO 8601 string, returning `"Invalid Date"` for
* invalid dates instead of throwing.
*
* @internal
*/
function formatDate(date) {
	try {
		return date.toISOString();
	} catch {
		return "Invalid Date";
	}
}
function safeToString(input) {
	try {
		const s = input.toString();
		return typeof s === "string" ? s : String(s);
	} catch {
		return "[toString threw]";
	}
}
function safeGet(input, key) {
	try {
		return input[key];
	} catch {
		return "[property access threw]";
	}
}
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/Inspectable.js
/**
* Controls how values appear in logs and debugging output.
*
* Effect data types use `Inspectable` to provide stable string, JSON, and
* Node.js inspection output. This keeps custom values readable in logs, REPLs,
* test failures, and diagnostics. This module defines the Node inspect symbol,
* the `Inspectable` interface, safe conversion helpers, and shared prototype or
* class implementations for custom values.
*
* @stability stable
* @since 2.0.0
*/
/**
* Defines the symbol used by Node.js for custom object inspection.
*
* **When to use**
*
* Use to implement Node.js custom inspection for a value.
*
* **Details**
*
* This symbol is recognized by Node.js's `util.inspect()` function and the REPL
* for custom object representation. When an object has a method with this symbol,
* it will be called to determine how the object should be displayed.
*
* **Example** (Defining custom Node inspection)
*
* ```ts import.meta.vitest
* import { Inspectable } from "effect"
*
* class CustomObject {
*   constructor(private value: string) {}
*
*   [Inspectable.NodeInspectSymbol]() {
*     return `CustomObject(${this.value})`
*   }
* }
*
* const obj = new CustomObject("hello")
* obj[Inspectable.NodeInspectSymbol]() // => "CustomObject(hello)"
* ```
*
* @stability stable
* @category symbols
* @since 2.0.0
*/
const NodeInspectSymbol = /*#__PURE__*/ Symbol.for("nodejs.util.inspect.custom");
/**
* Converts a value to its structured inspection representation.
*
* **When to use**
*
* Use when you need the structured representation of an inspectable value
* without risking unhandled errors.
*
* **Details**
*
* This function applies redaction before extracting data from objects that
* implement `toJSON`, recursively processes arrays, and handles errors
* gracefully. Plain objects are returned unchanged, so the result is not
* guaranteed to be accepted by `JSON.stringify`; it may still contain values
* such as `BigInt`, functions, or circular references.
*
* @see {@link toStringUnknown} for converting unknown values to strings
*
* @stability stable
* @category converting
* @since 4.0.0
*/
const toJson = (input) => {
	try {
		input = redact$2(input);
		if (hasProperty(input, "toJSON") && isFunction(input["toJSON"]) && input["toJSON"].length === 0) return input.toJSON();
		else if (Array.isArray(input)) return input.map(toJson);
		return input;
	} catch {
		return "[toJSON threw]";
	}
};
/**
* A base prototype object that implements the {@link Inspectable} interface.
*
* **When to use**
*
* Use as a prototype for plain objects that should share standard inspectable behavior.
*
* **Details**
*
* This object provides default implementations for the {@link Inspectable} methods.
* It can be used as a prototype for objects that want to be inspectable,
* or as a mixin to add inspection capabilities to existing objects.
*
* **Example** (Using the base inspectable prototype)
*
* ```ts import.meta.vitest
* import { Inspectable } from "effect"
*
* // Use as prototype
* const myObject = Object.create(Inspectable.BaseProto)
* myObject.name = "example"
* myObject.value = 42
*
* myObject.toString() // => "\"[toJSON threw]\""
*
* // Or extend in a constructor
* function MyClass(this: any, name: string) {
*   this.name = name
* }
* MyClass.prototype = Object.create(Inspectable.BaseProto)
* MyClass.prototype.constructor = MyClass
* ```
*
* @stability stable
* @category prototypes
* @since 2.0.0
*/
const BaseProto = {
	toJSON() {
		return toJson(this);
	},
	[NodeInspectSymbol]() {
		return this.toJSON();
	},
	toString() {
		return format$1(this.toJSON());
	}
};
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/internal/stackTraceLimit.js
/**
* Check if `Error.stackTraceLimit` is writable.
* Returns `false` if the property is frozen, non-writable, or `Error` is non-extensible.
*
* @internal
*/
const isStackTraceLimitWritable = () => {
	const desc = Object.getOwnPropertyDescriptor(Error, "stackTraceLimit");
	if (desc === void 0) return Object.isExtensible(Error);
	return Object.hasOwn(desc, "writable") ? desc.writable === true : desc.set !== void 0;
};
const canWriteStackTraceLimit = /*#__PURE__*/ isStackTraceLimitWritable();
/**
* Get the current `Error.stackTraceLimit` value.
* Returns `undefined` if the property doesn't exist.
*
* @internal
*/
const getStackTraceLimit = () => Error.stackTraceLimit;
/**
* Safely set `Error.stackTraceLimit` if possible, otherwise no-op.
*
* Accepts `undefined` so a value read via {@link getStackTraceLimit} can be
* restored faithfully.
*
* @internal
*/
const setStackTraceLimit = (value) => {
	if (canWriteStackTraceLimit) Error.stackTraceLimit = value;
};
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/Utils.js
/**
* Yields its wrapped value exactly once, then completes with the value sent
* back in.
*
* **When to use**
*
* Use to implement `[Symbol.iterator]()` on Effect-like types so they can be
* `yield*`-ed inside generator functions, such as `Effect.gen` and
* `Option.gen`.
*
* **Details**
*
* The first call to `next()` returns a fresh `{ value: self, done: false }`.
* Every subsequent call returns `{ value: a, done: true }` where `a` is the
* argument passed to `next()`. To keep `yield*` cheap, the completion result
* is the iterator itself rather than a new object, so only the iterator and
* the single yielded result are allocated per `yield*`.
*
* **Example** (Yielding a wrapped value in a generator)
*
* ```ts import.meta.vitest
* import { Utils } from "effect"
*
* const gen = new Utils.SingleShotGen<string, number>("hello")
*
* gen.next(0).value // => "hello"
*
* gen.next(42).value // => 42
* ```
*
* @see {@link Gen} for the type-level signature that relies on `SingleShotGen`
* @stability stable
* @category constructors
* @since 2.0.0
*/
var SingleShotGen = class {
	constructor(self) {
		this.value = self;
		this.done = false;
	}
	/**
	* Yields the stored value once, then completes with the value sent back in.
	*
	* **When to use**
	*
	* Use to advance a `SingleShotGen` through its single yield and completion
	* step.
	*
	* @since 2.0.0
	*/
	next(a) {
		if (this.done) {
			this.value = a;
			return this;
		}
		this.done = true;
		return {
			value: this.value,
			done: false
		};
	}
};
const pickInternalCall = () => {
	const InternalTypeId = "~effect/Utils/internal";
	const standard = { [InternalTypeId]: (body) => {
		return body();
	} };
	const forced = { [InternalTypeId]: (body) => {
		try {
			return body();
		} finally {}
	} };
	const limit = getStackTraceLimit();
	if (limit === 0) return forced[InternalTypeId];
	setStackTraceLimit(2);
	const error = standard[InternalTypeId](() => /* @__PURE__ */ new Error());
	setStackTraceLimit(limit);
	return error.stack?.includes(InternalTypeId) === true ? standard[InternalTypeId] : forced[InternalTypeId];
};
/** @internal */
const internalCall = /*#__PURE__*/ pickInternalCall();
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/internal/core.js
/** @internal */
const EffectTypeId = `~effect/Effect`;
/** @internal */
const ExitTypeId = `~effect/Exit`;
const effectVariance = {
	_A: identity,
	_E: identity,
	_R: identity
};
/** @internal */
const identifier = `${EffectTypeId}/identifier`;
/** @internal */
const args = `${EffectTypeId}/args`;
/** @internal */
const evaluate = `${EffectTypeId}/evaluate`;
/** @internal */
const contA = `${EffectTypeId}/successCont`;
/** @internal */
const contE = `${EffectTypeId}/failureCont`;
/** @internal */
const contAll = `${EffectTypeId}/ensureCont`;
/** @internal */
const Yield = /*#__PURE__*/ Symbol.for("effect/Effect/Yield");
/** @internal */
const PipeInspectableProto = {
	pipe() {
		return pipeArguments(this, arguments);
	},
	toJSON() {
		return { ...this };
	},
	toString() {
		return format$1(this.toJSON(), {
			ignoreToString: true,
			space: 2
		});
	},
	[NodeInspectSymbol]() {
		return this.toJSON();
	}
};
/** @internal */
const EffectProto = {
	[EffectTypeId]: effectVariance,
	...PipeInspectableProto,
	[Symbol.iterator]() {
		return new SingleShotGen(this);
	}
};
/** @internal */
const isEffect = (u) => hasProperty$1(u, EffectTypeId);
/** @internal */
const isExit = (u) => hasProperty$1(u, ExitTypeId);
/** @internal */
const CauseTypeId = "~effect/Cause";
/** @internal */
const CauseReasonTypeId = "~effect/Cause/Reason";
/** @internal */
const isCause = (self) => hasProperty$1(self, CauseTypeId);
/** @internal */
var CauseImpl = class {
	constructor(failures) {
		this[CauseTypeId] = CauseTypeId;
		this.reasons = failures;
	}
	pipe() {
		return pipeArguments(this, arguments);
	}
	toJSON() {
		return {
			_id: "Cause",
			reasons: this.reasons.map((f) => f.toJSON())
		};
	}
	toString() {
		return `Cause(${format$1(this.reasons)})`;
	}
	[NodeInspectSymbol]() {
		return this.toJSON();
	}
	[symbol](that) {
		return isCause(that) && this.reasons.length === that.reasons.length && this.reasons.every((e, i) => equals$1(e, that.reasons[i]));
	}
	[symbol$1]() {
		return array(this.reasons);
	}
};
const annotationsMap = /*#__PURE__*/ new WeakMap();
const annotateReasonMap = (reason, annotations, options) => {
	if (annotations.size === 0) return reason;
	const overwrite = options?.overwrite === true;
	const newAnnotations = new Map(reason.annotations);
	for (const [key, value] of annotations) if (overwrite || !newAnnotations.has(key)) newAnnotations.set(key, value);
	if (!overwrite && newAnnotations.size === reason.annotations.size) return reason;
	const self = Object.assign(Object.create(Object.getPrototypeOf(reason)), reason);
	self.annotations = newAnnotations;
	return self;
};
/** @internal */
var ReasonBase = class {
	constructor(_tag, annotations, originalError) {
		if (annotations !== constEmptyAnnotations && typeof originalError === "object" && originalError !== null && annotations.size > 0) {
			const prevAnnotations = annotationsMap.get(originalError);
			if (prevAnnotations) annotations = new Map([...prevAnnotations, ...annotations]);
			annotationsMap.set(originalError, annotations);
		}
		this[CauseReasonTypeId] = CauseReasonTypeId;
		this.annotations = annotations;
		this._tag = _tag;
	}
	annotate(annotations, options) {
		return annotateReasonMap(this, annotations.mapUnsafe, options);
	}
	pipe() {
		return pipeArguments(this, arguments);
	}
	[NodeInspectSymbol]() {
		return this.toString();
	}
};
/** @internal */
const constEmptyAnnotations = /*#__PURE__*/ new Map();
/** @internal */
var Fail = class extends ReasonBase {
	constructor(error, annotations = constEmptyAnnotations) {
		super("Fail", annotations, error);
		this.error = error;
	}
	toString() {
		return `Fail(${format$1(this.error)})`;
	}
	toJSON() {
		return {
			_tag: "Fail",
			error: this.error
		};
	}
	[symbol](that) {
		return isFailReason$1(that) && equals$1(this.error, that.error) && equals$1(this.annotations, that.annotations);
	}
	[symbol$1]() {
		const error = hash(this.error);
		return combine$1(combine$1(hash(this.annotations), error), string$1(this._tag));
	}
};
/** @internal */
const causeFromReasons = (reasons) => new CauseImpl(reasons);
const dedupeReasons = (self, that) => {
	const buckets = /* @__PURE__ */ new Map();
	const out = [];
	for (const reason of self.concat(that)) {
		const hash$2 = hash(reason);
		const bucket = buckets.get(hash$2);
		if (bucket === void 0) buckets.set(hash$2, [reason]);
		else if (bucket.some((previous) => equals$1(previous, reason))) continue;
		else bucket.push(reason);
		out.push(reason);
	}
	return out;
};
/** @internal */
const causeCombine = /*#__PURE__*/ dual(2, (self, that) => {
	if (self.reasons.length === 0) return that;
	else if (that.reasons.length === 0) return self;
	const newCause = new CauseImpl(dedupeReasons(self.reasons, that.reasons));
	return equals$1(self, newCause) ? self : newCause;
});
/**
* Appends the interrupts from `interrupts` that `self` does not contain yet.
* Unlike `causeCombine`, it never calls hash or equality methods, which can be
* user-defined, random, or throwing.
*
* @internal
*/
const causeAddInterrupts = (self, interrupts) => {
	const reasons = self.reasons.slice();
	for (const reason of interrupts.reasons) if (isInterruptReason(reason) && !reasons.some((r) => isInterruptReason(r) && r.fiberId === reason.fiberId && r.annotations === reason.annotations)) reasons.push(reason);
	return reasons.length === self.reasons.length ? self : new CauseImpl(reasons);
};
/** @internal */
const causeFail = (error) => new CauseImpl([new Fail(error)]);
/** @internal */
var Die = class extends ReasonBase {
	constructor(defect, annotations = constEmptyAnnotations) {
		super("Die", annotations, defect);
		this.defect = defect;
	}
	toString() {
		return `Die(${format$1(this.defect)})`;
	}
	toJSON() {
		return {
			_tag: "Die",
			defect: this.defect
		};
	}
	[symbol](that) {
		return isDieReason(that) && equals$1(this.defect, that.defect) && equals$1(this.annotations, that.annotations);
	}
	[symbol$1]() {
		const defect = hash(this.defect);
		return combine$1(combine$1(hash(this.annotations), defect), string$1(this._tag));
	}
};
/** @internal */
const causeDie = (defect) => new CauseImpl([new Die(defect)]);
/**
* Context.ts imports this module, so it registers `makeUnsafe` here instead.
*
* @internal
*/
const contextMaker = {};
/**
* Data-first `causeAnnotate` taking a plain annotation map, so the fiber
* runtime does not pull in `Function.dual` or wrap maps in a `Context`.
* Only reasons with their own `annotate` method receive a `Context`.
*
* @internal
*/
const causeAnnotateMap = (self, annotations, options, context) => {
	if (annotations.size === 0) return self;
	return new CauseImpl(self.reasons.map((f) => f.annotate === ReasonBase.prototype.annotate ? annotateReasonMap(f, annotations, options) : f.annotate(context ?? contextMaker.makeUnsafe(annotations), options)));
};
/** @internal */
const isFailReason$1 = (self) => self._tag === "Fail";
/** @internal */
const isDieReason = (self) => self._tag === "Die";
/** @internal */
const isInterruptReason = (self) => self._tag === "Interrupt";
function defaultEvaluate(_fiber) {
	return exitDie(`Effect.evaluate: Not implemented`);
}
/** @internal */
const makePrimitiveProto = (options) => ({
	...EffectProto,
	toJSON() {
		return {
			_id: "Effect",
			op: this[identifier],
			..."~effect/Effect/args" in this ? { args: this[args] } : void 0
		};
	},
	[identifier]: options.op,
	[evaluate]: options["~effect/Effect/evaluate"] ?? defaultEvaluate,
	[contA]: options[contA],
	[contE]: options[contE],
	[contAll]: options[contAll]
});
/** @internal */
const makePrimitive = (options) => {
	const Proto = makePrimitiveProto(options);
	const PrimitiveImpl = function(value) {
		this[args] = value;
	};
	PrimitiveImpl.prototype = Proto;
	return function(value) {
		return new PrimitiveImpl(value);
	};
};
/** @internal */
const makeExit = (options) => {
	const opHash = string$1(options.op);
	const Proto = {
		[ExitTypeId]: ExitTypeId,
		_tag: options.op,
		get [options.prop]() {
			return this[args];
		},
		...EffectProto,
		[identifier]: options.op,
		[evaluate]: options[evaluate],
		toString() {
			return `${options.op}(${format$1(this[args])})`;
		},
		toJSON() {
			return {
				_id: "Exit",
				_tag: options.op,
				[options.prop]: this[args]
			};
		},
		[symbol](that) {
			return isExit(that) && that._tag === this._tag && equals$1(this["~effect/Effect/args"], that["~effect/Effect/args"]);
		},
		[symbol$1]() {
			return combine$1(opHash, hash(this[args]));
		}
	};
	const ExitPrimitive = function(value) {
		this[args] = value;
	};
	ExitPrimitive.prototype = Proto;
	return function(value) {
		return new ExitPrimitive(value);
	};
};
/** @internal */
const exitSucceed = /*#__PURE__*/ makeExit({
	op: "Success",
	prop: "value",
	[evaluate](fiber) {
		const cont = fiber.getCont(contA);
		return cont ? cont[contA](this[args], fiber, this) : fiber.yieldWith(this);
	}
});
/** @internal */
const StackTraceKey = "effect/Cause/StackTrace";
/** @internal */
const InterruptorStackTrace = { key: "effect/Cause/InterruptorStackTrace" };
/** @internal */
const exitFailCause = /*#__PURE__*/ makeExit({
	op: "Failure",
	prop: "cause",
	[evaluate](fiber) {
		let cause = this[args];
		let annotated = false;
		if (fiber.cache.stackFrame) {
			cause = causeAnnotateMap(cause, /* @__PURE__ */ new Map([[StackTraceKey, fiber.cache.stackFrame]]));
			annotated = true;
		}
		let cont = fiber.getCont(contE);
		const interruptedCause = fiber._interruptedCause;
		if (interruptedCause && fiber.interruptible) {
			let skippedHandler = false;
			while (cont && fiber.interruptible) {
				skippedHandler ||= identifier in cont;
				cont = fiber.getCont(contE);
			}
			if (skippedHandler) cause = causeFromReasons(cause.reasons.filter((reason) => reason._tag !== "Fail"));
			cause = causeAddInterrupts(cause, interruptedCause);
			annotated = true;
		}
		return cont ? cont[contE](cause, fiber, annotated ? void 0 : this) : fiber.yieldWith(annotated ? exitFailCause(cause) : this);
	}
});
/** @internal */
const exitFail = (e) => exitFailCause(causeFail(e));
/** @internal */
const exitDie = (defect) => exitFailCause(causeDie(defect));
/** @internal */
const withFiber = /*#__PURE__*/ makePrimitive({
	op: "WithFiber",
	[evaluate](fiber) {
		return this[args](fiber);
	}
});
/** @internal */
const YieldableError = /*#__PURE__*/ function() {
	class YieldableError extends globalThis.Error {}
	const proto = /*#__PURE__*/ makePrimitiveProto({
		op: "YieldableError",
		[evaluate]() {
			return exitFail(this);
		}
	});
	delete proto.toString;
	Object.assign(YieldableError.prototype, proto);
	return YieldableError;
}();
/** @internal */
const Error$2 = /*#__PURE__*/ function() {
	const plainArgsSymbol = /*#__PURE__*/ Symbol.for("effect/Data/Error/plainArgs");
	return class Base extends YieldableError {
		constructor(args) {
			super(args?.message, args?.cause ? { cause: args.cause } : void 0);
			if (args) {
				assignProperties(this, args);
				Object.defineProperty(this, plainArgsSymbol, {
					value: args,
					enumerable: false
				});
			}
		}
		toJSON() {
			return {
				...this[plainArgsSymbol],
				...this
			};
		}
	};
}();
/** @internal */
const TaggedError$1 = (tag) => {
	class Base extends Error$2 {
		_tag = tag;
	}
	Base.prototype.name = tag;
	return Base;
};
/** @internal */
const DoneTypeId = "~effect/Cause/Done";
/** @internal */
const isDone = (u) => hasProperty$1(u, DoneTypeId);
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/Effectable.js
/**
* Create a low-level `Effect` prototype.
*
* **When to use**
*
* Use when you need to create a custom Effect-like value without extending a
* class, by providing a label and an evaluate function that receives the
* current fiber.
*
* **Details**
*
* When the effect is evaluated, it calls `evaluate` with the current fiber.
*
* @see {@link Class} for a class-based approach to defining custom Effect values
* @see {@link Mixin} for wrapping an existing class constructor
*
* @stability stable
* @category prototypes
* @since 4.0.0
*/
const Prototype = (options) => makePrimitiveProto({
	op: options.label,
	[evaluate]: options.evaluate
});
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/internal/fiberCachedKeys.js
/**
* Reading cached services by key lets bundlers drop unused service constructors.
*/
/** @internal */
const SchedulerKey = "effect/Scheduler";
/** @internal */
const MaxOpsBeforeYieldKey = "effect/Scheduler/MaxOpsBeforeYield";
/** @internal */
const PreventSchedulerYieldKey = "effect/Scheduler/PreventSchedulerYield";
/** @internal */
const TracerKey = "effect/Tracer";
/** @internal */
const ParentSpanKey$1 = "effect/Tracer/ParentSpan";
/** @internal */
const TracerEnabledKey = "effect/References/TracerEnabled";
/** @internal */
const CurrentStackFrameKey = "effect/References/CurrentStackFrame";
/** @internal */
const CurrentLogLevelKey = "effect/References/CurrentLogLevel";
/** @internal */
const MinimumLogLevelKey = "effect/References/MinimumLogLevel";
/** @internal */
const FiberRuntimeMetricsKey = "effect/Metric/FiberRuntimeMetrics";
/**
* Pre-register runtime keys so cache invalidation survives tree-shaking of
* their service constructors. `fiberCached: true` registers additional keys.
*
* @internal
*/
const fiberCachedKeys = /*#__PURE__*/ new Set([
	SchedulerKey,
	TracerKey,
	TracerEnabledKey,
	ParentSpanKey$1,
	CurrentLogLevelKey,
	MinimumLogLevelKey,
	CurrentStackFrameKey,
	FiberRuntimeMetricsKey,
	MaxOpsBeforeYieldKey,
	PreventSchedulerYieldKey
]);
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/internal/option.js
/**
* @since 2.0.0
*/
const TypeId$16 = "~effect/Option";
const CommonProto$1 = {
	[TypeId$16]: { _A: (_) => _ },
	...PipeInspectableProto,
	[Symbol.iterator]() {
		return new SingleShotGen(this);
	}
};
const SomeProto = /*#__PURE__*/ Object.defineProperty(/*#__PURE__*/ Object.assign(/*#__PURE__*/ Object.create(CommonProto$1), {
	_tag: "Some",
	_op: "Some",
	[symbol](that) {
		return isOption$1(that) && isSome$1(that) && equals$1(this.value, that.value);
	},
	[symbol$1]() {
		return combine(hash(this._tag))(hash(this.value));
	},
	toString() {
		return `some(${format$1(this.value)})`;
	},
	toJSON() {
		return {
			_id: "Option",
			_tag: this._tag,
			value: toJson(this.value)
		};
	}
}), "valueOrUndefined", { get() {
	return this.value;
} });
const NoneHash = /*#__PURE__*/ hash("None");
const NoneProto = /*#__PURE__*/ Object.assign(/*#__PURE__*/ Object.create(CommonProto$1), {
	_tag: "None",
	_op: "None",
	valueOrUndefined: void 0,
	[symbol](that) {
		return isOption$1(that) && isNone$1(that);
	},
	[symbol$1]() {
		return NoneHash;
	},
	toString() {
		return `none()`;
	},
	toJSON() {
		return {
			_id: "Option",
			_tag: this._tag
		};
	}
});
/** @internal */
const isOption$1 = (input) => hasProperty(input, TypeId$16);
/** @internal */
const isNone$1 = (fa) => fa._tag === "None";
/** @internal */
const isSome$1 = (fa) => fa._tag === "Some";
/** @internal */
const none$2 = /*#__PURE__*/ Object.create(NoneProto);
/** @internal */
const SomeImpl = function(value) {
	this.value = value;
};
SomeImpl.prototype = SomeProto;
/** @internal */
const some$1 = (value) => new SomeImpl(value);
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/internal/result.js
const TypeId$15 = "~effect/Result";
const CommonProto = {
	[TypeId$15]: {
		/* v8 ignore next 2 */
		_A: (_) => _,
		_E: (_) => _
	},
	...PipeInspectableProto,
	[Symbol.iterator]() {
		return new SingleShotGen(this);
	}
};
const SuccessProto = /*#__PURE__*/ Object.assign(/*#__PURE__*/ Object.create(CommonProto), {
	_tag: "Success",
	_op: "Success",
	[symbol](that) {
		return isResult(that) && isSuccess$2(that) && equals$1(this.success, that.success);
	},
	[symbol$1]() {
		return combine(hash(this._tag))(hash(this.success));
	},
	toString() {
		return `success(${format$1(this.success)})`;
	},
	toJSON() {
		return {
			_id: "Result",
			_tag: this._tag,
			success: toJson(this.success)
		};
	}
});
const FailureProto = /*#__PURE__*/ Object.assign(/*#__PURE__*/ Object.create(CommonProto), {
	_tag: "Failure",
	_op: "Failure",
	[symbol](that) {
		return isResult(that) && isFailure$1(that) && equals$1(this.failure, that.failure);
	},
	[symbol$1]() {
		return combine(hash(this._tag))(hash(this.failure));
	},
	toString() {
		return `failure(${format$1(this.failure)})`;
	},
	toJSON() {
		return {
			_id: "Result",
			_tag: this._tag,
			failure: toJson(this.failure)
		};
	}
});
/** @internal */
const isResult = (input) => hasProperty(input, TypeId$15);
/** @internal */
const isFailure$1 = (result) => result._tag === "Failure";
/** @internal */
const isSuccess$2 = (result) => result._tag === "Success";
/** @internal */
const FailureImpl = function(failure) {
	this.failure = failure;
};
FailureImpl.prototype = FailureProto;
/** @internal */
const SuccessImpl = function(success) {
	this.success = success;
};
SuccessImpl.prototype = SuccessProto;
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/Order.js
/**
* Defines comparison functions for ordered values.
*
* An `Order<A>` compares two `A` values and returns whether the first is less
* than, equal to, or greater than the second. Orders are used for sorting,
* choosing minimum or maximum values, checking ranges, and building ordered data
* structures. This module includes built-in orders, constructors for custom
* orders, tools for reversing and combining comparisons, tuple and struct
* helpers, comparison predicates, clamping, and reducer support.
*
* @stability stable
* @since 2.0.0
*/
/**
* Creates a new `Order` instance from a comparison function.
*
* **When to use**
*
* Use when you need a sorting rule not covered by the built-in orders or input
* mapping helpers, and you can provide a total comparison.
*
* **Details**
*
* Uses reference equality (`===`) as a shortcut: if `self === that`, it returns
* `0` without calling the comparison function. The comparison function should
* return `-1`, `0`, or `1`, and the returned order satisfies total ordering
* laws when the comparison function does.
*
* **Example** (Creating an Order)
*
* ```ts import.meta.vitest
* import { Order } from "effect"
*
* const byAge = Order.make<{ name: string; age: number }>((self, that) => {
*   if (self.age < that.age) return -1
*   if (self.age > that.age) return 1
*   return 0
* })
*
* byAge({ name: "Alice", age: 30 }, { name: "Bob", age: 25 }) // => 1
* byAge({ name: "Alice", age: 25 }, { name: "Bob", age: 30 }) // => -1
* ```
*
* @see {@link mapInput} to transform an order by mapping the input type
* @see {@link combine} to combine multiple orders
* @stability stable
* @category constructors
* @since 2.0.0
*/
function make$11(compare) {
	return (self, that) => self === that ? 0 : compare(self, that);
}
/**
* Order instance for strings that compares them lexicographically using JavaScript's `<` operator.
*
* **When to use**
*
* Use when you need lexicographic string ordering.
*
* **Details**
*
* Uses lexicographic dictionary ordering. The empty string is less than any
* non-empty string, and comparisons are case-sensitive.
*
* **Example** (Ordering strings)
*
* ```ts import.meta.vitest
* import { Order } from "effect"
*
* Order.String("apple", "banana") // => -1
* Order.String("banana", "apple") // => 1
* Order.String("apple", "apple") // => 0
* ```
*
* @see {@link mapInput} to compare objects by a string property
* @see {@link Struct} to combine with other orders for struct comparison
* @stability stable
* @category instances
* @since 4.0.0
*/
const String$5 = /*#__PURE__*/ make$11((self, that) => self < that ? -1 : 1);
/**
* Order instance for numbers that compares them numerically.
*
* **When to use**
*
* Use when you need numeric ordering for numbers.
*
* **Details**
*
* `0` is considered equal to `-0`. All `NaN` values are considered equal to
* each other, and any `NaN` is considered less than any non-`NaN` number. All
* other values use standard numeric comparison.
*
* **Example** (Ordering numbers)
*
* ```ts import.meta.vitest
* import { Order } from "effect"
*
* Order.Number(1, 1) // => 0
* Order.Number(1, 2) // => -1
* Order.Number(2, 1) // => 1
*
* Order.Number(0, -0) // => 0
* Order.Number(NaN, 1) // => -1
* ```
*
* @see {@link mapInput} to compare objects by a number property
* @see {@link BigInt} for bigint comparisons
* @stability stable
* @category instances
* @since 4.0.0
*/
const Number$4 = /*#__PURE__*/ make$11((self, that) => {
	if (globalThis.Number.isNaN(self) && globalThis.Number.isNaN(that)) return 0;
	if (globalThis.Number.isNaN(self)) return -1;
	if (globalThis.Number.isNaN(that)) return 1;
	return self < that ? -1 : 1;
});
/**
* Transforms an `Order` on type `A` into an `Order` on type `B` by providing a function that
* maps values of type `B` to values of type `A`.
*
* **When to use**
*
* Use when you need to adapt an `Order` to compare a larger value by one
* derived property.
*
* **Details**
*
* Applies the mapping function to both values before comparison. The mapping
* function should be pure and not have side effects so the ordering properties
* of the original order are preserved.
*
* **Example** (Mapping Input)
*
* ```ts import.meta.vitest
* import { Order } from "effect"
*
* const byLength = Order.mapInput(Order.Number, (s: string) => s.length)
*
* byLength("a", "bb") // => -1
* byLength("bb", "a") // => 1
* byLength("aa", "bb") // => 0
* ```
*
* @see {@link combine} to combine mapped orders for multi-criteria comparison
* @see {@link Struct} to create orders for structs with multiple fields
* @stability stable
* @category mapping
* @since 2.0.0
*/
const mapInput = /*#__PURE__*/ dual(2, (self, f) => make$11((b1, b2) => self(f(b1), f(b2))));
/**
* Checks whether one value is strictly greater than another according to the given order.
*
* **When to use**
*
* Use when you need a boolean greater-than predicate using an `Order`.
*
* **Details**
*
* Returns `true` if the order returns `1`, meaning the first value is greater
* than the second. Equal or lesser values return `false`.
*
* **Example** (Checking greater-than comparisons)
*
* ```ts import.meta.vitest
* import { Order } from "effect"
*
* const isGreaterThanNumber = Order.isGreaterThan(Order.Number)
*
* isGreaterThanNumber(2, 1) // => true
* isGreaterThanNumber(1, 2) // => false
* isGreaterThanNumber(1, 1) // => false
* ```
*
* @see {@link isGreaterThanOrEqualTo} for non-strict greater than or equal
* @see {@link isLessThan} for strict less than
* @stability stable
* @category predicates
* @since 4.0.0
*/
const isGreaterThan$1 = (O) => dual(2, (self, that) => O(self, that) === 1);
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/Option.js
/**
* Creates an `Option` representing the absence of a value.
*
* **When to use**
*
* Use to represent a missing or uninitialized value, such as returning "no
* result" from a function.
*
* **Details**
*
* - Returns `Option<never>`, which is a subtype of `Option<A>` for any `A`
* - Always returns the same singleton instance
*
* **Example** (Creating an empty Option)
*
* ```ts import.meta.vitest
* import { Option } from "effect"
*
* //      ┌─── Option<never>
* //      ▼
* const noValue = Option.none() // => Option.none()
* ```
*
* @see {@link some} for the opposite operation.
*
* @stability stable
* @category constructors
* @since 2.0.0
*/
const none$1 = () => none$2;
/**
* Wraps the given value into an `Option` to represent its presence.
*
* **When to use**
*
* Use to wrap a known present value as `Option`
* - Returning a successful result from a partial function
*
* **Details**
*
* - Always returns `Some<A>`
* - Does not filter `null` or `undefined`; use {@link fromNullishOr} for that
*
* **Example** (Wrapping a value)
*
* ```ts import.meta.vitest
* import { Option } from "effect"
*
* //      ┌─── Option<number>
* //      ▼
* const value = Option.some(1) // => Option.some(1)
* ```
*
* @see {@link none} for the opposite operation.
*
* @stability stable
* @category constructors
* @since 2.0.0
*/
const some = some$1;
/**
* Determines whether the given value is an `Option`.
*
* **When to use**
*
* Use to validate unknown values at runtime boundaries, such as type-narrowing
* in union types.
*
* **Details**
*
* - Returns `true` for both `Some` and `None` instances
* - Acts as a type guard, narrowing the input to `Option<unknown>`
*
* **Example** (Checking if a value is an Option)
*
* ```ts import.meta.vitest
* import { Option } from "effect"
*
* Option.isOption(Option.some(1)) // => true
* Option.isOption(Option.none()) // => true
* Option.isOption({}) // => false
* ```
*
* @see {@link isNone} to check for `None` specifically
* @see {@link isSome} to check for `Some` specifically
*
* @stability stable
* @category guards
* @since 2.0.0
*/
const isOption = isOption$1;
/**
* Checks whether an `Option` is `None` (absent).
*
* **When to use**
*
* Use when you need to branch on an absent `Option` before accessing `.value`.
*
* **Details**
*
* - Acts as a type guard, narrowing to `None<A>`
*
* **Example** (Checking for None)
*
* ```ts import.meta.vitest
* import { Option } from "effect"
*
* Option.isNone(Option.some(1)) // => false
* Option.isNone(Option.none()) // => true
* ```
*
* @see {@link isSome} for the opposite check.
*
* @stability stable
* @category guards
* @since 2.0.0
*/
const isNone = isNone$1;
/**
* Checks whether an `Option` contains a value (`Some`).
*
* **When to use**
*
* Use when you need to branch on a present `Option` before accessing `.value`.
*
* **Details**
*
* - Acts as a type guard, narrowing to `Some<A>`
*
* **Example** (Checking for Some)
*
* ```ts import.meta.vitest
* import { Option } from "effect"
*
* Option.isSome(Option.some(1)) // => true
* Option.isSome(Option.none()) // => false
* ```
*
* @see {@link isNone} for the opposite check.
*
* @stability stable
* @category guards
* @since 2.0.0
*/
const isSome = isSome$1;
/**
* Extracts the value from a `Some`, or returns `undefined` for `None`.
*
* **When to use**
*
* Use when you need to pass absent `Option` values to APIs that expect
* `undefined`.
*
* **Details**
*
* - `Some` → the inner value
* - `None` → `undefined`
*
* **Example** (Unwrapping to undefined)
*
* ```ts import.meta.vitest
* import { Option } from "effect"
*
* Option.getOrUndefined(Option.some(1)) // => 1
* Option.getOrUndefined(Option.none()) // => undefined
* ```
*
* @see {@link getOrNull} to return `null` instead
* @see {@link getOrElse} for a custom fallback
*
* @stability stable
* @category getters
* @since 2.0.0
*/
const getOrUndefined = /*#__PURE__*/ (/* @__PURE__ */ dual(2, (self, onNone) => isNone(self) ? onNone() : self.value))(constUndefined);
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/Context.js
/**
* Runtime type identifier attached to `Context` service keys and used by
* `isKey` to recognize them.
*
* @stability stable
* @category type IDs
* @since 4.0.0
*/
const ServiceTypeId = "~effect/Context/Service";
/**
* Creates a `Context` service key.
*
* **When to use**
*
* Use when you need to define a context service key for a dependency that must
* be provided by the surrounding context.
*
* **Details**
*
* Call `Context.Service("Key")` for a function-style key, or use the two-stage
* form `Context.Service<Self, Shape>()("Key")` for class-style service
* declarations. The returned key can be yielded as an Effect and passed to
* `Context.make`, `Context.add`, and the Context getter functions.
*
* **Gotchas**
*
* The string key is the runtime identity of the service. Reusing the same key
* string for unrelated services makes them occupy the same slot in a
* `Context`.
*
* **Example** (Creating service keys)
*
* ```ts import.meta.vitest
* import { Context } from "effect"
*
* // Create a simple service
* const Database = Context.Service<{
*   query: (sql: string) => string
* }>("Database")
*
* // Create a service class
* class Config extends Context.Service<Config, {
*   port: number
* }>()("Config") {}
*
* // Use the services to create contexts
* const db = Context.make(Database, {
*   query: (sql) => `Result: ${sql}`
* })
* const config = Context.make(Config, { port: 8080 })
* Context.get(db, Database).query("SELECT 1") // => "Result: SELECT 1"
* Context.get(config, Config).port // => 8080
* ```
*
* @see {@link Reference} for service keys with default values
*
* @stability stable
* @category services
* @since 4.0.0
*/
const Service = function() {
	function KeyClass() {}
	const self = KeyClass;
	Object.setPrototypeOf(self, ServiceProto);
	const init = (key, options) => {
		self.key = key;
		if (options?.defaultValue) {
			self[ReferenceTypeId] = ReferenceTypeId;
			self.defaultValue = options.defaultValue;
		}
		if (options?.make) self.make = options.make;
		if (options?.fiberCached) fiberCachedKeys.add(key);
		return self;
	};
	return arguments.length > 0 ? init(arguments[0], arguments[1]) : init;
};
const ServiceProto = /*#__PURE__*/ Object.assign({ [ServiceTypeId]: ServiceTypeId }, /*#__PURE__*/ Prototype({
	label: "Service",
	evaluate(fiber) {
		return exitSucceed(get(fiber.context, this));
	}
}), {
	toJSON() {
		return {
			_id: "Service",
			key: this.key
		};
	},
	of(self) {
		return self;
	},
	context(self) {
		return make$10(this, self);
	},
	use(f) {
		return withFiber((fiber) => f(get(fiber.context, this)));
	},
	useSync(f) {
		return withFiber((fiber) => exitSucceed(f(get(fiber.context, this))));
	}
});
const ReferenceTypeId = "~effect/Context/Reference";
const TypeId$14 = "~effect/Context";
const FlattenAfterBaseHits = 8;
const makeFlat = (cacheRoot, base, maxDepth) => {
	const self = Object.create(Proto$5);
	self.cacheRoot = cacheRoot ?? self;
	self.base = base;
	self.depth = 0;
	self.maxDepth = maxDepth;
	return self;
};
const makeOverlay = (cacheRoot, base, overlay, depth, maxDepth) => {
	const self = Object.create(OverlayProto);
	self.cacheRoot = cacheRoot ?? self;
	self.base = base;
	self.overlay = overlay;
	self.depth = depth;
	self._flat = void 0;
	self.baseHits = 0;
	self.maxDepth = maxDepth;
	return self;
};
const applyOverlays = (map, overlay) => {
	if (!overlay) return;
	applyOverlays(map, overlay.parent);
	map.set(overlay.key, overlay.value);
};
const flatten = (self) => {
	if (self._flat) return self._flat;
	if (!self.overlay) return self._flat = self.base;
	const map = new Map(self.base);
	applyOverlays(map, self.overlay);
	return self._flat = map;
};
const notFound = /*#__PURE__*/ Symbol();
const lookup = (self, key) => {
	const impl = self;
	if (impl.overlay !== void 0) return overlayLookup(impl, key);
	const value = impl.base.get(key);
	return value === void 0 && !impl.base.has(key) ? notFound : value;
};
const overlayLookup = (self, key) => {
	for (let overlay = self.overlay; overlay; overlay = overlay.parent) if (overlay.key === key) return overlay.value;
	const value = self.base.get(key);
	if (value === void 0 && !self.base.has(key)) return notFound;
	if (++self.baseHits >= self.base.size && self.baseHits >= FlattenAfterBaseHits) {
		self.base = self.mapUnsafe;
		self.overlay = void 0;
		self.depth = 0;
	}
	return value;
};
/**
* Creates a `Context` from an existing service map.
*
* **When to use**
*
* Use when constructing a low-level `Context` from a trusted map whose lifecycle
* you control.
*
* **Details**
*
* `options.maxDepth` sets how many `add` calls are kept as overlays before the
* context is rebased into a flat map (default `8`). Lower values make lookups
* cheaper, higher values make additions to a large base cheaper. Invalid
* values fall back to the default.
*
* Contexts derived with `add`, `pick`, `omit`, and `merge` keep the setting
* (`merge` from its first non-empty argument). `make`, `empty`, and `mergeAll`
* use the default. Layers are combined with `mergeAll`, so apply it to the
* final context rather than inside a layer.
*
* **Gotchas**
*
* Excessively large `maxDepth` values can cause stack overflow when overlays
* are materialized or rebased. Choose a modest value.
*
* The provided map is retained without copying and must not be mutated after
* construction. Prefer `empty`, `make`, `add`, or `merge` for normal Context
* construction.
*
* **Example** (Creating a context from a map)
*
* ```ts import.meta.vitest
* import { Context } from "effect"
*
* // Create a context from a Map (unsafe)
* const map = new Map([
*   ["Logger", { log: (_msg: string) => {} }]
* ])
*
* const context = Context.makeUnsafe(map)
* context.mapUnsafe.size // => 1
* ```
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const makeUnsafe$2 = (mapUnsafe, options) => {
	const maxDepth = options?.maxDepth;
	return makeFlat(void 0, mapUnsafe, Number.isInteger(maxDepth) && maxDepth >= 0 ? maxDepth : 8);
};
contextMaker.makeUnsafe = (mapUnsafe) => makeFlat(void 0, mapUnsafe, 8);
const Proto$5 = {
	get mapUnsafe() {
		return this.base;
	},
	...PipeInspectableProto,
	[TypeId$14]: { _Services: identity },
	toJSON() {
		return {
			_id: "Context",
			services: Array.from(this.mapUnsafe, ([key, value]) => ({
				key,
				value
			}))
		};
	},
	[symbol](that) {
		if (!isContext(that)) return false;
		const self = this.mapUnsafe;
		const other = that.mapUnsafe;
		if (self.size !== other.size) return false;
		for (const [key, value] of self) if (!other.has(key) || !equals$1(value, other.get(key))) return false;
		return true;
	},
	[symbol$1]() {
		return number$1(this.mapUnsafe.size);
	}
};
const OverlayProto = /*#__PURE__*/ Object.create(Proto$5, { mapUnsafe: {
	get() {
		return flatten(this);
	},
	enumerable: true,
	configurable: true
} });
/** @internal */
const hasSameCache = (self, that) => self.cacheRoot === that.cacheRoot;
/**
* Checks whether the provided argument is a `Context`.
*
* **When to use**
*
* Use to narrow an unknown value before passing it to APIs that require a
* `Context`.
*
* **Details**
*
* This checks the runtime `Context` marker and does not inspect which services
* the context contains.
*
* **Gotchas**
*
* This guard only proves that the value is a `Context`; it does not prove that
* any specific service is present.
*
* **Example** (Checking for contexts)
*
* ```ts import.meta.vitest
* import { Context } from "effect"
* Context.isContext(Context.empty()) // => true
* ```
*
* @see {@link isKey} for checking service keys
* @see {@link isReference} for checking references with defaults
*
* @stability stable
* @category guards
* @since 2.0.0
*/
const isContext = (u) => hasProperty$1(u, TypeId$14);
/**
* Checks whether the provided argument is a `Reference`.
*
* **Example** (Checking for references)
*
* ```ts import.meta.vitest
* import { Context } from "effect"
*
* const LoggerRef = Context.Reference("Logger", {
*   defaultValue: () => ({ log: (_msg: string) => {} })
* })
*
* Context.isReference(LoggerRef) // => true
* Context.isReference(Context.Service("Key")) // => false
* ```
*
* @stability stable
* @category guards
* @since 3.11.0
*/
const isReference = (u) => !!u[ReferenceTypeId];
/**
* Returns an empty `Context`.
*
* **Example** (Creating an empty context)
*
* ```ts import.meta.vitest
* import { Context } from "effect"
* Context.empty().mapUnsafe.size // => 0
* ```
*
* @stability stable
* @category constructors
* @since 2.0.0
*/
const empty$1 = () => emptyContext;
const emptyContext = /*#__PURE__*/ makeUnsafe$2(/*#__PURE__*/ new Map());
/**
* Creates a new `Context` with a single service associated to the key.
*
* **Example** (Creating a context with one service)
*
* ```ts import.meta.vitest
* import { Context } from "effect"
*
* const Port = Context.Service<{ PORT: number }>("Port")
*
* const context = Context.make(Port, { PORT: 8080 })
*
* Context.get(context, Port).PORT // => 8080
* ```
*
* @stability stable
* @category constructors
* @since 2.0.0
*/
const make$10 = (key, service) => makeUnsafe$2(/* @__PURE__ */ new Map([[key.key, service]]));
/**
* Adds a service to a given `Context`.
*
* **When to use**
*
* Use when you need to store a known service value in a `Context`.
*
* **Details**
*
* If the context already contains the same service key, the new service
* replaces the previous one.
*
* **Example** (Adding a service to a context)
*
* ```ts import.meta.vitest
* import { Context, pipe } from "effect"
*
* const Port = Context.Service<{ PORT: number }>("Port")
* const Timeout = Context.Service<{ TIMEOUT: number }>("Timeout")
*
* const someContext = Context.make(Port, { PORT: 8080 })
*
* const context = pipe(
*   someContext,
*   Context.add(Timeout, { TIMEOUT: 5000 })
* )
*
* const values = [Context.get(context, Port).PORT, Context.get(context, Timeout).TIMEOUT]
* values // => [8080, 5000]
* ```
*
* @see {@link addOrOmit} for adding or removing a service from an `Option`
*
* @stability stable
* @category combining
* @since 2.0.0
*/
const add = /*#__PURE__*/ dual(3, (self, key, service) => addUnsafe(self, key.key, service));
/**
* Adds a service by key to a given `Context` using a string key.
*
* @stability stable
* @category combining
* @since 4.0.0
*/
const addUnsafe = (self, key, service) => {
	const impl = self;
	const cacheRoot = fiberCachedKeys.has(key) ? void 0 : impl.cacheRoot;
	if (impl.depth >= impl.maxDepth) {
		const map = new Map(impl._flat ?? impl.base);
		if (!impl._flat) applyOverlays(map, impl.overlay);
		map.set(key, service);
		return makeFlat(cacheRoot, map, impl.maxDepth);
	}
	return makeOverlay(cacheRoot, impl.base, {
		key,
		value: service,
		parent: impl.overlay
	}, impl.depth + 1, impl.maxDepth);
};
/** @internal */
const getOrUndefinedUnsafe = (self, key) => {
	const value = lookup(self, key);
	return value === notFound ? void 0 : value;
};
/**
* Gets the service for a key, throwing if an absent non-reference key cannot be
* resolved.
*
* **When to use**
*
* Use when you need to read a service from a context whose type does not prove
* the service is present.
*
* **Details**
*
* If the key is a `Context.Reference` and no override is stored in the
* context, its cached default value is returned. For absent non-reference keys,
* this function throws a runtime error.
*
* **Example** (Getting services unsafely)
*
* ```ts import.meta.vitest
* import { Context, Option } from "effect"
*
* const Port = Context.Service<{ PORT: number }>("Port")
* const Timeout = Context.Service<{ TIMEOUT: number }>("Timeout")
*
* const context = Context.make(Port, { PORT: 8080 })
*
* Context.getUnsafe(context, Port).PORT // => 8080
* Context.getOption(context, Timeout) // => Option.none()
* ```
*
* @see {@link get} for type-checked service access
* @see {@link getOption} for optional service access
*
* @stability stable
* @category unsafe
* @since 4.0.0
*/
const getUnsafe = /*#__PURE__*/ dual(2, (self, service) => {
	const value = lookup(self, service.key);
	if (value === notFound) {
		if (isReference(service)) return getDefaultValue(service);
		throw serviceNotFoundError(service);
	}
	return value;
});
/**
* Gets a service from the context that corresponds to the given key.
*
* **When to use**
*
* Use when you need type-checked access to a service already included in the
* context type.
*
* **Example** (Getting a service from a context)
*
* ```ts import.meta.vitest
* import { Context, pipe } from "effect"
*
* const Port = Context.Service<{ PORT: number }>("Port")
* const Timeout = Context.Service<{ TIMEOUT: number }>("Timeout")
*
* const context = pipe(
*   Context.make(Port, { PORT: 8080 }),
*   Context.add(Timeout, { TIMEOUT: 5000 })
* )
*
* Context.get(context, Timeout).TIMEOUT // => 5000
* ```
*
* @see {@link getOption} for optional service access
* @see {@link getOrElse} for fallback values
*
* @stability stable
* @category getters
* @since 2.0.0
*/
const get = getUnsafe;
const defaultValueCacheKey = "~effect/Context/defaultValue";
const getDefaultValue = (ref) => {
	if (defaultValueCacheKey in ref) return ref[defaultValueCacheKey];
	return ref[defaultValueCacheKey] = ref.defaultValue();
};
/**
* Reads a reference, falling back to its cached default.
*
* @internal
*/
const getReferenceUnsafe = (self, ref) => {
	const value = lookup(self, ref.key);
	return value === notFound ? getDefaultValue(ref) : value;
};
const serviceNotFoundError = (service) => {
	const error = /* @__PURE__ */ new Error(`Service not found${service.key ? `: ${String(service.key)}` : ""}`);
	if (error.stack) {
		const lines = error.stack.split("\n");
		lines.splice(1, 3);
		error.stack = lines.join("\n");
	}
	return error;
};
/**
* Creates a context key with a default value.
*
* **When to use**
*
* Use when you need to define a context key with a lazily computed default
* value.
*
* **Details**
*
* `Context.Reference` allows you to create a key that can hold a value. You
* can provide a default value for the service, which will automatically be used
* when the context is accessed, or override it with a custom implementation
* when needed. The default value is computed lazily and cached on the
* reference.
*
* **Example** (Creating references with default values)
*
* ```ts import.meta.vitest
* import { Context } from "effect"
*
* // Create a reference with a default value
* const messages: Array<string> = []
* const LoggerRef = Context.Reference("Logger", {
*   defaultValue: () => ({ log: (msg: string) => messages.push(`Default: ${msg}`) })
* })
*
* // The reference provides the default value when accessed from an empty context
* const context = Context.empty()
* const logger = Context.get(context, LoggerRef)
*
* // You can also override the default value
* const customContext = Context.make(LoggerRef, {
*   log: (msg: string) => messages.push(`Custom: ${msg}`)
* })
* const customLogger = Context.get(customContext, LoggerRef)
* logger.log("default")
* customLogger.log("message")
* messages // => ["Default: default", "Custom: message"]
* ```
*
* @see {@link Service} for required services without default values
*
* @stability stable
* @category services
* @since 3.11.0
*/
const Reference = Service;
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/internal/array.js
/**
* @since 2.0.0
*/
/** @internal */
const isArrayNonEmpty$1 = (self) => self.length > 0;
globalThis.Array.isArray;
/**
* Checks whether a mutable `Array` is non-empty, narrowing the type to
* `NonEmptyArray`.
*
* **When to use**
*
* Use when you need the narrowed value to remain a mutable `Array` after proving
* it has at least one element.
*
* **Example** (Checking for a non-empty array)
*
* ```ts import.meta.vitest
* import { Array } from "effect"
*
* Array.isArrayNonEmpty([]) // => false
* Array.isArrayNonEmpty([1, 2, 3]) // => true
* ```
*
* @see {@link isReadonlyArrayNonEmpty} — readonly variant
* @see {@link isArrayEmpty} — opposite check
*
* @stability stable
* @category guards
* @since 4.0.0
*/
const isArrayNonEmpty = isArrayNonEmpty$1;
/**
* Checks whether a `ReadonlyArray` is non-empty, narrowing the type to
* `NonEmptyReadonlyArray`.
*
* **When to use**
*
* Use when you need to prove a readonly array has at least one element without
* requiring mutable array methods afterward.
*
* **Example** (Checking for a non-empty readonly array)
*
* ```ts import.meta.vitest
* import { Array } from "effect"
*
* Array.isReadonlyArrayNonEmpty([]) // => false
* Array.isReadonlyArrayNonEmpty([1, 2, 3]) // => true
* ```
*
* @see {@link isArrayNonEmpty} — mutable variant
* @see {@link isReadonlyArrayEmpty} — opposite check
*
* @stability stable
* @category guards
* @since 4.0.0
*/
const isReadonlyArrayNonEmpty = isArrayNonEmpty$1;
/**
* Creates an empty array.
*
* **When to use**
*
* Use to create a typed empty array without allocating placeholder elements.
*
* **Example** (Creating an empty array)
*
* ```ts import.meta.vitest
* import { Array } from "effect"
*
* Array.empty<number>() // => []
* ```
*
* @see {@link of} — create a single-element array
* @see {@link make} — create from multiple values
*
* @stability stable
* @category constructors
* @since 2.0.0
*/
const empty = () => [];
/**
* Transforms each element using a function, returning a new array.
*
* **When to use**
*
* Use to transform each element independently while preserving the array shape.
*
* **Details**
*
* The function receives `(element, index)`. The return type preserves
* `NonEmptyArray`.
*
* **Example** (Doubling values)
*
* ```ts import.meta.vitest
* import { Array } from "effect"
*
* Array.map([1, 2, 3], (x) => x * 2) // => [2, 4, 6]
* ```
*
* @see {@link flatMap} — map and flatten
*
* @stability stable
* @category mapping
* @since 2.0.0
*/
const map$2 = /*#__PURE__*/ dual(2, (self, f) => self.map(f));
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/Duration.js
const TypeId$13 = "~effect/Duration";
const bigint0$2 = /*#__PURE__*/ BigInt(0);
const bigint1$1 = /*#__PURE__*/ BigInt(1);
const bigint2 = /*#__PURE__*/ BigInt(2);
const bigint10$1 = /*#__PURE__*/ BigInt(10);
const bigint1e3 = /*#__PURE__*/ BigInt(1e3);
const bigint1e6 = /*#__PURE__*/ BigInt(1e6);
const bigint1e9 = /*#__PURE__*/ BigInt(1e9);
const bigintNanosPerMinute = /*#__PURE__*/ BigInt(6e10);
const bigintNanosPerHour = /*#__PURE__*/ BigInt(36e11);
const bigintNanosPerDay = /*#__PURE__*/ BigInt(864e11);
const bigintNanosPerWeek = /*#__PURE__*/ BigInt(6048e11);
const roundTiesAwayFromZero = (input) => BigInt(Math.sign(input) * Math.round(Math.abs(input)));
const roundMillisToNanos = (millis) => Number.isInteger(millis) ? BigInt(millis) * bigint1e6 : roundTiesAwayFromZero(millis * 1e6);
const fromNanosNumber = (nanos) => make$9(Number.isFinite(nanos) ? roundTiesAwayFromZero(nanos) : nanos);
const nanosToUnit = (nanos, divisor) => {
	const value = Number(nanos);
	if (Number.isFinite(value)) return value / divisor;
	const scale = BigInt(divisor);
	return Number(nanos / scale) + Number(nanos % scale) / divisor;
};
const parseNanos = (input, scale) => {
	const decimalIndex = input.indexOf(".");
	if (decimalIndex === -1) return BigInt(input) * scale;
	const isNegative = input[0] === "-";
	const fractional = input.slice(decimalIndex + 1);
	const fractionalScale = bigint10$1 ** BigInt(fractional.length);
	const scaled = (BigInt(input.slice(isNegative ? 1 : 0, decimalIndex)) * fractionalScale + BigInt(fractional)) * scale;
	return divideTiesAwayFromZero(isNegative ? -scaled : scaled, fractionalScale);
};
const divideTiesAwayFromZero = (numerator, denominator) => {
	const absolute = numerator < bigint0$2 ? -numerator : numerator;
	const rounded = absolute / denominator + (absolute % denominator * bigint2 >= denominator ? bigint1$1 : bigint0$2);
	return numerator < bigint0$2 ? -rounded : rounded;
};
const fromMillisString = (input, scale) => {
	const millis = Number(input) * scale;
	if (!Number.isFinite(millis)) return make$9(millis);
	const nanos = parseNanos(input, BigInt(scale) * bigint1e6);
	return make$9(Number.isInteger(millis) && BigInt(millis) * bigint1e6 === nanos ? millis : nanos);
};
const DURATION_REGEXP = /^(-?\d+(?:\.\d+)?)\s+(nanos?|micros?|millis?|seconds?|minutes?|hours?|days?|weeks?)$/;
/**
* Decodes a `Duration.Input` into a `Duration`.
*
* **When to use**
*
* Use when the input has already been validated or comes from a trusted source
* and throwing is acceptable for invalid duration syntax.
*
* **Gotchas**
*
* If the input is not a valid `Duration.Input`, it throws an error.
*
* **Example** (Decoding duration inputs)
*
* ```ts import.meta.vitest
* import { Duration } from "effect"
*
* Duration.fromInputUnsafe(1000) // => Duration.millis(1000)
* Duration.fromInputUnsafe("5 seconds") // => Duration.seconds(5)
* Duration.fromInputUnsafe("Infinity") // => Duration.infinity
* Duration.fromInputUnsafe([2, 500_000_000]) // => Duration.nanos(2_500_000_000n)
* ```
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const fromInputUnsafe = (input) => {
	switch (typeof input) {
		case "number": return millis(input);
		case "bigint": return nanos(input);
		case "string": {
			if (input === "Infinity") return infinity;
			if (input === "-Infinity") return negativeInfinity;
			const match = DURATION_REGEXP.exec(input);
			if (!match) break;
			const [_, valueStr, unit] = match;
			if (unit === "nano" || unit === "nanos") return nanos(parseNanos(valueStr, bigint1$1));
			if (unit === "micro" || unit === "micros") return nanos(parseNanos(valueStr, bigint1e3));
			switch (unit) {
				case "milli":
				case "millis": return fromMillisString(valueStr, 1);
				case "second":
				case "seconds": return fromMillisString(valueStr, 1e3);
				case "minute":
				case "minutes": return fromMillisString(valueStr, 6e4);
				case "hour":
				case "hours": return fromMillisString(valueStr, 36e5);
				case "day":
				case "days": return fromMillisString(valueStr, 864e5);
				case "week":
				case "weeks": return fromMillisString(valueStr, 6048e5);
			}
			break;
		}
		case "object": {
			if (input === null) break;
			if (TypeId$13 in input) return input;
			if (Array.isArray(input)) {
				if (input.length !== 2 || !input.every(isNumber)) return invalid$1(input);
				if (Number.isNaN(input[0]) || Number.isNaN(input[1])) return zero$1;
				if (input[0] === -1e400 || input[1] === -1e400) return negativeInfinity;
				if (input[0] === 1e400 || input[1] === 1e400) return infinity;
				const nanos = input[0] * 1e9 + input[1];
				return Number.isFinite(nanos) && Number.isInteger(input[0]) && Number.isInteger(input[1]) ? make$9(BigInt(input[0]) * bigint1e9 + BigInt(input[1])) : fromNanosNumber(nanos);
			}
			const obj = input;
			let millis = 0;
			if (obj.weeks) millis += obj.weeks * 6048e5;
			if (obj.days) millis += obj.days * 864e5;
			if (obj.hours) millis += obj.hours * 36e5;
			if (obj.minutes) millis += obj.minutes * 6e4;
			if (obj.seconds) millis += obj.seconds * 1e3;
			if (obj.milliseconds) millis += obj.milliseconds;
			if (!obj.microseconds && !obj.nanoseconds) {
				if (!Number.isFinite(millis)) return make$9(millis);
				const exact = sumObjectNanos(obj);
				return exact === void 0 || BigInt(millis) * bigint1e6 === exact ? make$9(millis) : make$9(exact);
			}
			const nanos = millis * 1e6 + (obj.microseconds ?? 0) * 1e3 + (obj.nanoseconds ?? 0);
			const exact = Number.isFinite(nanos) ? sumObjectNanos(obj) : void 0;
			return exact === void 0 ? fromNanosNumber(nanos) : make$9(exact);
		}
	}
	return invalid$1(input);
};
const isIntegerOrUnset = (n) => !n || Number.isInteger(n);
const sumObjectNanos = (obj) => {
	if (!isIntegerOrUnset(obj.weeks) || !isIntegerOrUnset(obj.days) || !isIntegerOrUnset(obj.hours) || !isIntegerOrUnset(obj.minutes) || !isIntegerOrUnset(obj.seconds) || !isIntegerOrUnset(obj.milliseconds) || !isIntegerOrUnset(obj.microseconds) || !isIntegerOrUnset(obj.nanoseconds)) return void 0;
	let nanos = bigint0$2;
	if (obj.weeks) nanos += BigInt(obj.weeks) * bigintNanosPerWeek;
	if (obj.days) nanos += BigInt(obj.days) * bigintNanosPerDay;
	if (obj.hours) nanos += BigInt(obj.hours) * bigintNanosPerHour;
	if (obj.minutes) nanos += BigInt(obj.minutes) * bigintNanosPerMinute;
	if (obj.seconds) nanos += BigInt(obj.seconds) * bigint1e9;
	if (obj.milliseconds) nanos += BigInt(obj.milliseconds) * bigint1e6;
	if (obj.microseconds) nanos += BigInt(obj.microseconds) * bigint1e3;
	if (obj.nanoseconds) nanos += BigInt(obj.nanoseconds);
	return nanos;
};
const invalid$1 = (input) => {
	throw new Error(`Invalid Input: ${input}`);
};
const zeroDurationValue = {
	_tag: "Millis",
	millis: 0
};
const infinityDurationValue = { _tag: "Infinity" };
const negativeInfinityDurationValue = { _tag: "NegativeInfinity" };
const DurationProto = {
	[TypeId$13]: TypeId$13,
	[symbol$1]() {
		switch (this.value._tag) {
			case "Millis": return hash(roundMillisToNanos(this.value.millis));
			case "Nanos": return hash(this.value.nanos);
			default: return structure(this.value);
		}
	},
	[symbol](that) {
		return isDuration(that) && equals(this, that);
	},
	toString() {
		switch (this.value._tag) {
			case "Infinity": return "Infinity";
			case "NegativeInfinity": return "-Infinity";
			case "Nanos": return `${this.value.nanos} nanos`;
			case "Millis": return `${this.value.millis} millis`;
		}
	},
	toJSON() {
		switch (this.value._tag) {
			case "Millis": return {
				_id: "Duration",
				_tag: "Millis",
				millis: this.value.millis
			};
			case "Nanos": return {
				_id: "Duration",
				_tag: "Nanos",
				nanos: String(this.value.nanos)
			};
			case "Infinity": return {
				_id: "Duration",
				_tag: "Infinity"
			};
			case "NegativeInfinity": return {
				_id: "Duration",
				_tag: "NegativeInfinity"
			};
		}
	},
	[NodeInspectSymbol]() {
		return this.toJSON();
	},
	pipe() {
		return pipeArguments(this, arguments);
	}
};
const make$9 = (input) => {
	const duration = Object.create(DurationProto);
	if (typeof input === "number") {
		if (isNaN(input) || input === 0 || Object.is(input, -0)) duration.value = zeroDurationValue;
		else if (!Number.isFinite(input)) duration.value = input > 0 ? infinityDurationValue : negativeInfinityDurationValue;
		else if (!Number.isInteger(input)) duration.value = {
			_tag: "Nanos",
			nanos: roundMillisToNanos(input)
		};
		else duration.value = {
			_tag: "Millis",
			millis: input
		};
	} else if (input === bigint0$2) duration.value = zeroDurationValue;
	else duration.value = {
		_tag: "Nanos",
		nanos: input
	};
	return duration;
};
/**
* Checks whether a value is a Duration.
*
* **Example** (Checking for durations)
*
* ```ts import.meta.vitest
* import { Duration } from "effect"
*
* Duration.isDuration(Duration.seconds(1)) // => true
* Duration.isDuration(1000) // => false
* ```
*
* @stability stable
* @category guards
* @since 2.0.0
*/
const isDuration = (u) => hasProperty(u, TypeId$13);
/**
* A Duration representing zero time.
*
* **Example** (Referencing the zero duration)
*
* ```ts import.meta.vitest
* import { Duration } from "effect"
*
* Duration.toMillis(Duration.zero) // => 0
* ```
*
* @stability stable
* @category constructors
* @since 2.0.0
*/
const zero$1 = /*#__PURE__*/ make$9(0);
/**
* A Duration representing infinite time.
*
* **Example** (Referencing infinite duration)
*
* ```ts import.meta.vitest
* import { Duration } from "effect"
*
* Duration.toMillis(Duration.infinity) // => Infinity
* ```
*
* @stability stable
* @category constructors
* @since 2.0.0
*/
const infinity = /*#__PURE__*/ make$9(1e400);
/**
* A Duration representing negative infinite time.
*
* **Example** (Referencing negative infinite duration)
*
* ```ts import.meta.vitest
* import { Duration } from "effect"
*
* Duration.toMillis(Duration.negativeInfinity) // => -Infinity
* ```
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const negativeInfinity = /*#__PURE__*/ make$9(-1e400);
/**
* Creates a Duration from nanoseconds.
*
* **Example** (Creating durations from nanoseconds)
*
* ```ts import.meta.vitest
* import { Duration } from "effect"
*
* Duration.nanos(500_000_000n) // => Duration.nanos(500_000_000n)
* ```
*
* @stability stable
* @category constructors
* @since 2.0.0
*/
const nanos = (nanos) => make$9(nanos);
/**
* Creates a Duration from milliseconds.
*
* **Example** (Creating durations from milliseconds)
*
* ```ts import.meta.vitest
* import { Duration } from "effect"
*
* Duration.toMillis(Duration.millis(1000)) // => 1000
* ```
*
* @stability stable
* @category constructors
* @since 2.0.0
*/
const millis = (millis) => make$9(millis);
/**
* Converts a Duration to milliseconds.
*
* **Example** (Converting durations to milliseconds)
*
* ```ts import.meta.vitest
* import { Duration } from "effect"
*
* Duration.toMillis(Duration.seconds(5)) // => 5000
* Duration.toMillis(Duration.minutes(2)) // => 120_000
* ```
*
* @stability stable
* @category getters
* @since 2.0.0
*/
const toMillis = (self) => match(fromInputUnsafe(self), {
	onMillis: identity,
	onNanos: (nanos) => nanosToUnit(nanos, 1e6),
	onInfinity: () => 1e400,
	onNegativeInfinity: () => -1e400
});
/**
* Gets the duration in nanoseconds as a bigint.
*
* **When to use**
*
* Use when the duration is known to be finite and you need the nanosecond value
* as a `bigint`.
*
* **Details**
*
* Millisecond-backed fractional durations are rounded to the nearest
* nanosecond, with ties away from zero.
*
* **Gotchas**
*
* If the duration is infinite, it throws an error.
*
* **Example** (Reading nanoseconds unsafely)
*
* ```ts import.meta.vitest
* import { Duration } from "effect"
*
* Duration.toNanosUnsafe(Duration.seconds(2)) // => 2_000_000_000n
*
* // Duration.toNanosUnsafe(Duration.infinity)
* // throws Error: "Cannot convert infinite duration to nanos"
* ```
*
* @stability stable
* @category getters
* @since 4.0.0
*/
const toNanosUnsafe = (input) => {
	const self = fromInputUnsafe(input);
	switch (self.value._tag) {
		case "Infinity":
		case "NegativeInfinity": throw new Error("Cannot convert infinite duration to nanos");
		case "Nanos": return self.value.nanos;
		case "Millis": return roundMillisToNanos(self.value.millis);
	}
};
/**
* Pattern matches on the representation of a `Duration`.
*
* **Details**
*
* Provide handlers for millisecond-backed values, nanosecond-backed values,
* and positive infinity. Use `onNegativeInfinity` to handle negative infinity
* separately; otherwise negative infinity is handled by `onInfinity`.
*
* **Example** (Pattern matching on duration representations)
*
* ```ts import.meta.vitest
* import { Duration } from "effect"
*
* Duration.match(Duration.seconds(5), {
*   onMillis: (millis) => `${millis} milliseconds`,
*   onNanos: (nanos) => `${nanos} nanoseconds`,
*   onInfinity: () => "infinite"
* }) // => "5000 milliseconds"
* ```
*
* @stability stable
* @category pattern matching
* @since 2.0.0
*/
const match = /*#__PURE__*/ dual(2, (self, options) => {
	switch (self.value._tag) {
		case "Millis": return options.onMillis(self.value.millis);
		case "Nanos": return options.onNanos(self.value.nanos);
		case "Infinity": return options.onInfinity();
		case "NegativeInfinity": return (options.onNegativeInfinity ?? options.onInfinity)();
	}
});
/**
* Pattern matches on two `Duration`s, providing handlers that receive both values.
*
* **Example** (Pattern matching on duration pairs)
*
* ```ts import.meta.vitest
* import { Duration } from "effect"
*
* Duration.matchPair(Duration.seconds(3), Duration.seconds(2), {
*   onMillis: (a, b) => a + b,
*   onNanos: (a, b) => Number(a + b),
*   onInfinity: () => Infinity
* }) // => 5000
* ```
*
* @stability stable
* @category pattern matching
* @since 4.0.0
*/
const matchPair = /*#__PURE__*/ dual(3, (self, that, options) => {
	if (self.value._tag === "Infinity" || self.value._tag === "NegativeInfinity" || that.value._tag === "Infinity" || that.value._tag === "NegativeInfinity") return options.onInfinity(self, that);
	if (self.value._tag === "Millis") return that.value._tag === "Millis" ? options.onMillis(self.value.millis, that.value.millis) : options.onNanos(toNanosUnsafe(self), that.value.nanos);
	else return options.onNanos(self.value.nanos, toNanosUnsafe(that));
});
/**
* Provides an `Equivalence` instance for comparing `Duration` values.
*
* **Example** (Comparing durations for equivalence)
*
* ```ts import.meta.vitest
* import { Duration } from "effect"
*
* Duration.Equivalence(Duration.seconds(5), Duration.millis(5000)) // => true
* ```
*
* @stability stable
* @category instances
* @since 2.0.0
*/
const Equivalence$3 = (self, that) => matchPair(self, that, {
	onMillis: (self, that) => self === that,
	onNanos: (self, that) => self === that,
	onInfinity: (self, that) => self.value._tag === that.value._tag
});
/**
* Checks whether two Durations are equal.
*
* **Example** (Checking duration equality)
*
* ```ts import.meta.vitest
* import { Duration } from "effect"
*
* Duration.equals(Duration.seconds(5), Duration.millis(5000)) // => true
* ```
*
* @stability stable
* @category predicates
* @since 2.0.0
*/
const equals = /*#__PURE__*/ dual(2, (self, that) => Equivalence$3(self, that));
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/Scheduler.js
let defaultScheduler;
/**
* The scheduler of fibers whose context provides none. `Scheduler` resolves to
* the same instance, so a fiber and `Context.get` agree on the scheduler in use.
*
* @internal
*/
const getDefaultScheduler = () => defaultScheduler ??= new MixedScheduler();
const setMicrotask = (f) => {
	let cancelled = false;
	Promise.resolve().then(() => {
		if (!cancelled) f();
	});
	return () => {
		cancelled = true;
	};
};
const setTimer = "setImmediate" in globalThis ? (f) => {
	const timer = globalThis.setImmediate(f);
	return () => globalThis.clearImmediate(timer);
} : (f) => {
	const timer = setTimeout(f, 0);
	return () => clearTimeout(timer);
};
const setImmediate = (f) => {
	try {
		return setTimer(f);
	} catch {
		return setMicrotask(f);
	}
};
var PriorityBuckets = class {
	buckets = [];
	scheduleTask(task, priority) {
		const buckets = this.buckets;
		const len = buckets.length;
		let bucket;
		let index = 0;
		for (; index < len; index++) {
			if (buckets[index][0] > priority) break;
			bucket = buckets[index];
		}
		if (bucket && bucket[0] === priority) bucket[1].push(task);
		else if (index === len) buckets.push([priority, [task]]);
		else buckets.splice(index, 0, [priority, [task]]);
	}
	drain() {
		const buckets = this.buckets;
		this.buckets = [];
		return buckets;
	}
};
/**
* Provides a scheduler implementation that batches queued tasks and dispatches them by
* priority.
*
* **When to use**
*
* Use when you need the default runtime scheduler directly, including a
* scheduler that batches queued work by priority and preserves FIFO order within
* each priority.
*
* **Details**
*
* `MixedScheduler` supports synchronous and asynchronous execution modes, uses
* operation counts to decide when fibers should yield, and is the default
* scheduler implementation.
*
* **Gotchas**
*
* On Cloudflare Workers, request-owned scheduler timers can be discarded,
* leaving shared fibers suspended. Use `new MixedScheduler("sync")` for the
* whole application; see `HttpRouter.toWebHandler` for a recipe.
* Sync mode does not yield to the event loop: CPU-heavy work delays other
* requests, and I/O-polling loops can exhaust the CPU limit. It does not fix
* request-owned timers (such as `Effect.sleep`) or request-bound async contexts.
*
* @stability stable
* @category models
* @since 2.0.0
*/
var MixedScheduler = class {
	executionMode;
	setImmediate;
	constructor(executionMode = "async", setImmediateFn) {
		this.executionMode = executionMode;
		this.setImmediate = setImmediateFn ?? (executionMode === "sync" ? setMicrotask : setImmediate);
	}
	/**
	* Returns whether the fiber has reached its operation budget and should yield.
	*
	* **When to use**
	*
	* Use to decide whether a fiber should yield after consuming its current
	* operation budget.
	*
	* @since 2.0.0
	*/
	shouldYield(fiber) {
		return fiber.currentOpCount >= fiber.cache.maxOpsBeforeYield;
	}
	/**
	* Creates a dispatcher that schedules work through this scheduler.
	*
	* **When to use**
	*
	* Use when you need a standalone dispatcher from a scheduler instance, for
	* example in tests that enqueue tasks and then flush them deterministically.
	*
	* @since 4.0.0
	*/
	makeDispatcher() {
		return new MixedSchedulerDispatcher(this.setImmediate);
	}
};
var MixedSchedulerDispatcher = class {
	tasks = /*#__PURE__*/ new PriorityBuckets();
	running = void 0;
	setImmediate;
	constructor(setImmediateFn = setImmediate) {
		this.setImmediate = setImmediateFn;
	}
	/**
	* @since 2.0.0
	*/
	scheduleTask(task, priority) {
		this.tasks.scheduleTask(task, priority);
		if (this.running === void 0) this.running = this.setImmediate(this.afterScheduled);
	}
	/**
	* @since 2.0.0
	*/
	afterScheduled = () => {
		this.running = void 0;
		this.runTasks();
	};
	/**
	* @since 2.0.0
	*/
	runTasks() {
		const buckets = this.tasks.drain();
		for (let i = 0; i < buckets.length; i++) {
			const toRun = buckets[i][1];
			for (let j = 0; j < toRun.length; j++) toRun[j]();
		}
	}
	/**
	* @since 2.0.0
	*/
	flush() {
		while (this.tasks.buckets.length > 0) {
			if (this.running !== void 0) {
				this.running();
				this.running = void 0;
			}
			this.runTasks();
		}
	}
};
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/Data.js
/**
* Provides a base class for immutable data types.
*
* **When to use**
*
* Use when you need a lightweight immutable value type with `.pipe()` support.
*
* **Details**
*
* Extend `Class` with a type parameter to declare fields. The constructor
* accepts those fields as a single object argument. When there are no fields
* the argument is optional. Instances are `Readonly` and `Pipeable`.
*
* **Example** (Defining a value class)
*
* ```ts import.meta.vitest
* import { Data, Equal } from "effect"
*
* class Person extends Data.Class<{ readonly name: string }> {}
*
* Equal.equals(new Person({ name: "Mike" }), new Person({ name: "Mike" })) // => true
* ```
*
* @see {@link TaggedClass} — adds a `_tag` field
* @see {@link Error} — yieldable error variant
*
* @stability stable
* @category constructors
* @since 2.0.0
*/
const Class$1 = class extends Class$2 {
	constructor(props) {
		super();
		if (props) assignProperties(this, props);
	}
};
/**
* Generates a random lowercase hexadecimal string, optimized for lengths that
* are multiples of 8.
*
* **Details**
*
* `length` is not validated. The function generates `length >>> 3` random
* 8-character words, so non-negative lengths below `2 ** 32` are rounded down
* to a multiple of 8 and other values follow JavaScript's unsigned 32-bit
* coercion rules.
*
* This function uses `Math.random()` and is not cryptographically secure. For
* security-sensitive values, draw bytes with the `randomBytes` method of the
* `SecureRandom` service from `effect/crypto/SecureRandom`, and encode them with
* {@link encode}.
*
* @stability stable
* @category encoding
* @since 4.0.0
*/
const random = (length) => {
	switch (length) {
		case 16: return random16();
		case 32: return random32();
		default: {
			let result = "";
			for (let i = length >>> 3; i > 0; i--) result += random8();
			return result;
		}
	}
};
const hexCharCodes = /*#__PURE__*/ Uint8Array.from("0123456789abcdef", (c) => c.charCodeAt(0));
const randomWord = () => Math.random() * 4294967296 >>> 0;
const random8 = () => {
	const a = randomWord();
	return String.fromCharCode(hexCharCodes[a >>> 28], hexCharCodes[a >>> 24 & 15], hexCharCodes[a >>> 20 & 15], hexCharCodes[a >>> 16 & 15], hexCharCodes[a >>> 12 & 15], hexCharCodes[a >>> 8 & 15], hexCharCodes[a >>> 4 & 15], hexCharCodes[a & 15]);
};
const random16 = () => {
	const a = randomWord();
	const b = randomWord();
	return String.fromCharCode(hexCharCodes[a >>> 28], hexCharCodes[a >>> 24 & 15], hexCharCodes[a >>> 20 & 15], hexCharCodes[a >>> 16 & 15], hexCharCodes[a >>> 12 & 15], hexCharCodes[a >>> 8 & 15], hexCharCodes[a >>> 4 & 15], hexCharCodes[a & 15], hexCharCodes[b >>> 28], hexCharCodes[b >>> 24 & 15], hexCharCodes[b >>> 20 & 15], hexCharCodes[b >>> 16 & 15], hexCharCodes[b >>> 12 & 15], hexCharCodes[b >>> 8 & 15], hexCharCodes[b >>> 4 & 15], hexCharCodes[b & 15]);
};
const random32 = () => {
	const a = randomWord();
	const b = randomWord();
	const c = randomWord();
	const d = randomWord();
	return String.fromCharCode(hexCharCodes[a >>> 28], hexCharCodes[a >>> 24 & 15], hexCharCodes[a >>> 20 & 15], hexCharCodes[a >>> 16 & 15], hexCharCodes[a >>> 12 & 15], hexCharCodes[a >>> 8 & 15], hexCharCodes[a >>> 4 & 15], hexCharCodes[a & 15], hexCharCodes[b >>> 28], hexCharCodes[b >>> 24 & 15], hexCharCodes[b >>> 20 & 15], hexCharCodes[b >>> 16 & 15], hexCharCodes[b >>> 12 & 15], hexCharCodes[b >>> 8 & 15], hexCharCodes[b >>> 4 & 15], hexCharCodes[b & 15], hexCharCodes[c >>> 28], hexCharCodes[c >>> 24 & 15], hexCharCodes[c >>> 20 & 15], hexCharCodes[c >>> 16 & 15], hexCharCodes[c >>> 12 & 15], hexCharCodes[c >>> 8 & 15], hexCharCodes[c >>> 4 & 15], hexCharCodes[c & 15], hexCharCodes[d >>> 28], hexCharCodes[d >>> 24 & 15], hexCharCodes[d >>> 20 & 15], hexCharCodes[d >>> 16 & 15], hexCharCodes[d >>> 12 & 15], hexCharCodes[d >>> 8 & 15], hexCharCodes[d >>> 4 & 15], hexCharCodes[d & 15]);
};
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/Tracer.js
/**
* Defines the low-level tracing model used by Effect.
*
* A span records the lifetime of an operation, including its name, parent,
* attributes, links, annotations, sampling decision, kind, and completion
* status. The module also defines the tracer service, parent-span context,
* external span support, trace propagation settings, and the default in-memory
* span implementation.
*
* @stability stable
* @since 2.0.0
*/
/**
* Defines the string key for the parent-span context service.
*
* **When to use**
*
* Use when you need the raw context key for parent span lookup in lower-level
* tracing code.
*
* **Example** (Reading the parent span key)
*
* ```ts import.meta.vitest
* import { Tracer } from "effect"
*
* // The key used to identify parent spans in the context
* Tracer.ParentSpanKey // => "effect/Tracer/ParentSpan"
* ```
*
* @stability stable
* @category constants
* @since 4.0.0
*/
const ParentSpanKey = "effect/Tracer/ParentSpan";
/**
* Context service containing the `Span` or `ExternalSpan` to use as the parent
* of newly-created child spans.
*
* **Example** (Accessing the parent span)
*
* ```ts import.meta.vitest
* import { Effect, Tracer } from "effect"
*
* // Access the parent span from the context
* const program = Effect.gen(function*() {
*   const parentSpan = yield* Effect.service(Tracer.ParentSpan)
*   return parentSpan.spanId
* })
*
* const parent = Tracer.externalSpan({ spanId: "span-123", traceId: "trace-456" })
* await Effect.runPromise(Effect.provideService(program, Tracer.ParentSpan, parent)) // => "span-123"
* ```
*
* @stability stable
* @category services
* @since 2.0.0
*/
var ParentSpan = class extends (/*#__PURE__*/ Service()(ParentSpanKey)) {};
/**
* Creates a `Tracer` value from a tracer implementation object.
*
* **When to use**
*
* Use to create a custom tracing backend value that Effect can use when
* creating spans.
*
* **Details**
*
* `make` returns the supplied implementation object unchanged. The object must
* satisfy the `Tracer` contract, including a `span` method that returns a
* `Span`.
*
* @see {@link Span} for the span values returned by tracer implementations
*
* @stability stable
* @category constructors
* @since 2.0.0
*/
const make$8 = (options) => options;
/**
* Context reference for disabling trace propagation.
*
* **When to use**
*
* Use to prevent spans in a scope from propagating tracing context.
*
* **Details**
*
* When enabled on fiber or span annotations, new spans are created as
* non-propagating no-op spans and disabled spans are skipped when deriving a
* parent span.
*
* **Example** (Disabling span propagation)
*
* ```ts import.meta.vitest
* import { Effect, Tracer } from "effect"
*
* // Disable span propagation for a specific effect
* const program = Tracer.DisablePropagation.pipe(
*   Effect.provideService(Tracer.DisablePropagation, true)
* )
*
* await Effect.runPromise(program) // => true
* ```
*
* @stability stable
* @category services
* @since 3.12.0
*/
const DisablePropagation = /*#__PURE__*/ Reference("effect/Tracer/DisablePropagation", { defaultValue: constFalse });
/**
* Context reference for controlling the current trace level for dynamic filtering.
*
* **When to use**
*
* Use to set the default trace level for spans in a scope when span options do
* not provide `level`.
*
* **Details**
*
* The default value is `"Info"`. Span creation uses `options.level ??
* CurrentTraceLevel` before applying `MinimumTraceLevel`.
*
* @see {@link MinimumTraceLevel} for the threshold that decides whether spans at that level are sampled
*
* @stability stable
* @category services
* @since 4.0.0
*/
const CurrentTraceLevel = /*#__PURE__*/ Reference("effect/Tracer/CurrentTraceLevel", { defaultValue: () => "Info" });
/**
* Context reference for setting the minimum trace level threshold. Spans and their
* descendants below this level will have their sampling decision forced to
* false, preventing them from being exported.
*
* **When to use**
*
* Use to set the trace-level threshold that controls whether spans are sampled
* by default.
*
* **Details**
*
* The default value is `"All"`. Span creation compares the span level from
* `options.level ?? CurrentTraceLevel` against this threshold.
*
* **Gotchas**
*
* Explicit `options.sampled` bypasses threshold computation.
*
* @see {@link CurrentTraceLevel} for the default span level used when options do not specify one
*
* @stability stable
* @category services
* @since 4.0.0
*/
const MinimumTraceLevel = /*#__PURE__*/ Reference("effect/Tracer/MinimumTraceLevel", { defaultValue: () => "All" });
/**
* The default `Tracer` implementation backing the `Tracer` reference. It
* creates in-memory `NativeSpan` instances and does not export them anywhere.
*
* **Details**
*
* Runtime code can compare the active tracer against `nativeTracer` to detect
* that no tracing backend is installed and skip work that only a backend could
* observe, such as recording span attributes.
*
* @stability stable
* @category references
* @since 4.0.0
*/
const nativeTracer = /*#__PURE__*/ make$8({ span: (options) => new NativeSpan(options) });
/**
* Default in-memory `Span` implementation used by the native tracer. It
* generates span and trace identifiers, stores attributes, events, and links,
* and records `Started` or `Ended` status.
*
* **Details**
*
* The constructor initializes the span with `Started` status. Trace and span
* identifiers, the attribute map, and the event list are created lazily on
* first access, so spans that are never inspected allocate as little as
* possible. Attributes, events, links, and status are mutated through `Span`
* methods. Once the span has ended, those methods do nothing, so a second `end`
* keeps the original end time and exit.
*
* @see {@link Span} for the interface implemented by native spans
*
* @stability stable
* @category models
* @since 4.0.0
*/
var NativeSpan = class {
	_tag = "Span";
	sampled;
	name;
	parent;
	annotations;
	links;
	startTime;
	kind;
	status;
	_traceId = void 0;
	_spanId = void 0;
	_attributes = void 0;
	_events = void 0;
	constructor(options) {
		this.name = options.name;
		this.parent = options.parent;
		this.annotations = options.annotations;
		this.links = options.links;
		this.startTime = options.startTime;
		this.kind = options.kind;
		this.sampled = options.sampled;
		this.status = {
			_tag: "Started",
			startTime: options.startTime
		};
	}
	get traceId() {
		return this._traceId ??= getOrUndefined(this.parent)?.traceId ?? random(32);
	}
	get spanId() {
		return this._spanId ??= random(16);
	}
	get attributes() {
		return this._attributes ??= /* @__PURE__ */ new Map();
	}
	get events() {
		return this._events ??= [];
	}
	end(endTime, exit) {
		if (this.status._tag === "Ended") return;
		this.status = {
			_tag: "Ended",
			endTime,
			exit,
			startTime: this.status.startTime
		};
	}
	attribute(key, value) {
		if (this.status._tag === "Ended") return;
		this.attributes.set(key, value);
	}
	event(name, startTime, attributes) {
		if (this.status._tag === "Ended") return;
		this.events.push([
			name,
			startTime,
			attributes ?? {}
		]);
	}
	addLinks(links) {
		if (this.status._tag === "Ended") return;
		this.links.push(...links);
	}
};
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/internal/references.js
/** @internal */
const CurrentStackFrame = /*#__PURE__*/ Reference(CurrentStackFrameKey, { defaultValue: constUndefined });
/** @internal */
const TracerTimingEnabled = /*#__PURE__*/ Reference("effect/References/TracerTimingEnabled", { defaultValue: constTrue });
/** @internal */
const TracerSpanAnnotations = /*#__PURE__*/ Reference("effect/References/TracerSpanAnnotations", { defaultValue: () => ({}) });
/** @internal */
const TracerSpanLinks = /*#__PURE__*/ Reference("effect/References/TracerSpanLinks", { defaultValue: () => [] });
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/internal/tracer.js
/** @internal */
const makeStackCleaner = (line) => (stack) => {
	let cache;
	return () => {
		if (cache !== void 0) return cache;
		const trace = stack();
		if (!trace) return void 0;
		const lines = trace.split("\n");
		if (lines[line] !== void 0) {
			cache = lines[line].trim();
			return cache;
		}
	};
};
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/internal/effect.js
/** @internal */
var Interrupt = class extends ReasonBase {
	constructor(fiberId, annotations = constEmptyAnnotations) {
		super("Interrupt", annotations, "Interrupted");
		this.fiberId = fiberId;
	}
	toString() {
		return `Interrupt(${this.fiberId})`;
	}
	toJSON() {
		return {
			_tag: "Interrupt",
			fiberId: this.fiberId
		};
	}
	[symbol](that) {
		return isInterruptReason(that) && this.fiberId === that.fiberId && this.annotations === that.annotations;
	}
	[symbol$1]() {
		return string$1(`${this._tag}:${this.fiberId}`);
	}
};
/** @internal */
const causeInterrupt = (fiberId) => new CauseImpl([new Interrupt(fiberId)]);
/** @internal */
const hasFails = (self) => self.reasons.some(isFailReason$1);
/** @internal */
const hasDies = (self) => self.reasons.some(isDieReason);
/**
* Defects take precedence over typed failures when causes are combined: if
* the cause contains a `Die`, every `Fail` becomes a `Die`. `Done` signals
* stay typed so pulls still complete.
*
* @internal
*/
const causeElectDefects = (self) => hasDies(self) && hasFails(self) ? causeFromReasons(self.reasons.map((reason) => reason._tag === "Fail" && !isDone(reason.error) ? new Die(reason.error, reason.annotations) : reason)) : self;
/** @internal */
const hasInterrupts = (self) => self.reasons.some(isInterruptReason);
/** @internal */
const causeMap = /*#__PURE__*/ dual(2, (self, f) => {
	let hasFail = false;
	const failures = self.reasons.map((failure) => {
		if (isFailReason$1(failure)) {
			hasFail = true;
			return new Fail(f(failure.error), failure.annotations);
		}
		return failure;
	});
	return hasFail ? causeFromReasons(failures) : self;
});
/** @internal */
const FiberTypeId = "~effect/Fiber";
const fiberVariance = {
	_A: identity,
	_E: identity
};
let nextFiberId = 0;
const AsyncResource = /*#__PURE__*/ (() => {
	try {
		return globalThis.process?.getBuiltinModule?.("node:async_hooks")?.AsyncResource;
	} catch {
		return;
	}
})();
const captureAsyncContext = () => AsyncResource === void 0 ? void 0 : new AsyncResource("effect/Fiber");
/** @internal */
const getCurrentFiber = () => globalThis[currentFiberTypeId];
/** @internal */
var FiberImpl = class {
	constructor(context, interruptible = true) {
		this.setContext(context);
		this.id = ++nextFiberId;
		this.currentOpCount = 0;
		this.interruptible = interruptible;
		this._stack = [];
		this._observers = void 0;
		this._exit = void 0;
		this._children = void 0;
		this._interruptedCause = void 0;
		this._yielded = void 0;
		this._autoYielded = false;
		this._running = false;
		this._deferredInterrupt = false;
		this._parent = void 0;
		this._asyncContext = void 0;
		this.cache.runtimeMetrics?.recordFiberStart(this.context);
	}
	get [FiberTypeId]() {
		return fiberVariance;
	}
	get currentDispatcher() {
		return this._dispatcher ??= this.cache.scheduler.makeDispatcher();
	}
	getRef(ref) {
		return getReferenceUnsafe(this.context, ref);
	}
	addObserver(cb) {
		if (this._exit) {
			cb(this._exit);
			return constVoid;
		}
		(this._observers ??= []).push(cb);
		return () => this.removeObserver(cb);
	}
	removeObserver(cb) {
		if (this._exit || this._observers === void 0) return;
		const index = this._observers.indexOf(cb);
		if (index >= 0) this._observers.splice(index, 1);
	}
	interruptUnsafe(fiberId, annotations) {
		if (this._exit) return;
		let cause = causeInterrupt(fiberId);
		if (this.cache.stackFrame) cause = causeAnnotateMap(cause, /* @__PURE__ */ new Map([[StackTraceKey, this.cache.stackFrame]]));
		if (annotations) cause = causeAnnotateMap(cause, annotations.mapUnsafe);
		this._interruptedCause = this._interruptedCause ? causeAddInterrupts(this._interruptedCause, cause) : cause;
		if (this.interruptible) {
			if (this._running) this._deferredInterrupt = true;
			else this.evaluate(failCause$1(this._interruptedCause));
		}
	}
	pollUnsafe() {
		return this._exit;
	}
	evaluate(effect) {
		if (this._exit) return;
		else if (this._asyncContext !== void 0) {
			const asyncContext = this._asyncContext;
			this._asyncContext = void 0;
			try {
				return asyncContext.runInAsyncScope(this.evaluate, this, effect);
			} finally {
				asyncContext.emitDestroy();
			}
		} else if (this._yielded !== void 0) {
			const yielded = this._yielded;
			this._yielded = void 0;
			yielded();
		}
		const exit = this.runLoop(effect);
		if (exit === Yield) {
			this._asyncContext = captureAsyncContext();
			return;
		}
		const interruptChildren = fiberMiddleware.interruptChildren && fiberMiddleware.interruptChildren(this, exit);
		if (interruptChildren !== void 0) {
			this.interruptible = false;
			return this.evaluate(interruptChildren);
		}
		this._exit = exit;
		this.cache.runtimeMetrics?.recordFiberEnd(this.context, this._exit);
		if (this._parent) {
			this._parent._children?.delete(this);
			this._parent = void 0;
		}
		if (this._observers !== void 0) {
			const observers = this._observers;
			this._observers = void 0;
			for (let i = 0; i < observers.length; i++) observers[i](exit);
		}
		this._stack.length = 0;
		this._children = void 0;
		this.context = empty$1();
		const cache = this.cache;
		if (cache.span !== void 0 || cache.stackFrame !== void 0) this.cache = {
			...cache,
			span: void 0,
			stackFrame: void 0
		};
	}
	runLoop(effect) {
		const prevFiber = globalThis[currentFiberTypeId];
		globalThis[currentFiberTypeId] = this;
		const prevRunning = this._running;
		this._running = true;
		let yielding = false;
		let resuming = this._autoYielded;
		this._autoYielded = false;
		let current = effect;
		this.currentOpCount = resuming ? 1 : 0;
		try {
			while (true) try {
				if (this._deferredInterrupt) {
					this._deferredInterrupt = false;
					current = failCause$1(this._interruptedCause);
				}
				this.currentOpCount++;
				const cache = this.cache;
				if (!resuming && !yielding && !cache.preventYield && cache.scheduler.shouldYield(this)) {
					yielding = true;
					current = this.yieldNow(current, 0, true);
				} else {
					resuming = false;
					current = cache.tracerContext ? cache.tracerContext(current, this) : current[evaluate](this);
				}
				if (current === Yield) {
					const yielded = this._yielded;
					if ("~effect/Exit" in yielded) {
						this._deferredInterrupt = false;
						this._yielded = void 0;
						return yielded;
					} else if (this._deferredInterrupt) {
						this._yielded = void 0;
						yielded();
						continue;
					}
					return Yield;
				}
			} catch (error) {
				if (!hasProperty$1(current, "~effect/Effect/evaluate")) return exitDie(`Fiber.runLoop: Not a valid effect: ${String(current)}`);
				current = exitDie(error);
			}
		} finally {
			this._running = prevRunning;
			globalThis[currentFiberTypeId] = prevFiber;
		}
	}
	getCont(symbol) {
		if (this._deferredInterrupt) {
			this._deferredInterrupt = false;
			return deferredInterruptCont;
		}
		while (true) {
			const op = this._stack.pop();
			if (!op) return void 0;
			const all = op[contAll];
			if (all !== void 0) {
				const cont = all.call(op, this);
				if (cont) {
					cont[symbol] = cont;
					return cont;
				}
			}
			if (op[symbol]) return op;
		}
	}
	succeedWith(value) {
		if ((++this.currentOpCount & maxInlineSteps - 1) === 0) return exitSucceed(value);
		const cont = this.getCont(contA);
		return cont ? cont[contA](value, this) : this.yieldWith(exitSucceed(value));
	}
	yieldWith(value) {
		this._yielded = value;
		return Yield;
	}
	yieldNow(effect, priority = 0, automatic = false) {
		let resumed = false;
		this.currentDispatcher.scheduleTask(() => {
			if (resumed) return;
			this._autoYielded = automatic;
			this.evaluate(effect);
		}, priority);
		return this.yieldWith(() => {
			resumed = true;
		});
	}
	children() {
		return this._children ??= /* @__PURE__ */ new Set();
	}
	pipe() {
		return pipeArguments(this, arguments);
	}
	setContext(context) {
		const previous = this.context;
		this.context = context;
		if (previous !== void 0 && hasSameCache(previous, context)) return;
		const root = context.cacheRoot;
		const cache = root._fiberCache ??= makeFiberContextCache(context);
		if (this.cache?.scheduler !== cache.scheduler) this._dispatcher = void 0;
		this.cache = cache;
	}
	get currentSpanLocal() {
		const span = this.cache.span;
		return span?._tag === "Span" ? span : void 0;
	}
};
const makeFiberContextCache = (context) => {
	const get = (key) => getOrUndefinedUnsafe(context, key);
	const currentTracer = get(TracerKey);
	return {
		scheduler: get("effect/Scheduler") ?? getDefaultScheduler(),
		tracer: currentTracer,
		tracerContext: currentTracer?.["context"],
		tracerEnabled: get("effect/References/TracerEnabled") ?? true,
		span: get(ParentSpanKey$1),
		logLevel: get("effect/References/CurrentLogLevel") ?? "Info",
		minimumLogLevel: get("effect/References/MinimumLogLevel") ?? "Info",
		stackFrame: get(CurrentStackFrameKey),
		runtimeMetrics: get(FiberRuntimeMetricsKey),
		maxOpsBeforeYield: get("effect/Scheduler/MaxOpsBeforeYield") ?? 2048,
		preventYield: get("effect/Scheduler/PreventSchedulerYield") ?? false
	};
};
const deferredInterruptCont = {
	[contA](_value, fiber) {
		return failCause$1(fiber._interruptedCause);
	},
	[contE](_cause, fiber) {
		return failCause$1(fiber._interruptedCause);
	}
};
const maxInlineSteps = 32;
const fiberMiddleware = { interruptChildren: void 0 };
const fiberStackAnnotations = (fiber) => {
	if (!fiber.cache.stackFrame) return void 0;
	const annotations = /* @__PURE__ */ new Map();
	annotations.set(InterruptorStackTrace.key, fiber.cache.stackFrame);
	return makeUnsafe$2(annotations);
};
/** @internal */
const fiberAwaitAll = (self) => callback((resume) => {
	const iter = self[Symbol.iterator]();
	const exits = [];
	let cancel = void 0;
	function loop() {
		let result = iter.next();
		while (!result.done) {
			if (result.value._exit) {
				exits.push(result.value._exit);
				result = iter.next();
				continue;
			}
			cancel = result.value.addObserver((exit) => {
				exits.push(exit);
				loop();
			});
			return;
		}
		resume(succeed$3(exits));
	}
	loop();
	return sync$1(() => cancel?.());
});
/** @internal */
const fiberInterruptAll = (fibers) => withFiber((parent) => {
	const annotations = fiberStackAnnotations(parent);
	let fiberArr = empty();
	for (const fiber of fibers) {
		fiber.interruptUnsafe(parent.id, annotations);
		fiberArr.push(fiber);
	}
	return asVoid(fiberAwaitAll(fiberArr));
});
/** @internal */
const succeed$3 = exitSucceed;
/** @internal */
const failCause$1 = exitFailCause;
/** @internal */
const fail$3 = exitFail;
/** @internal */
const sync$1 = /*#__PURE__*/ makePrimitive({
	op: "Sync",
	[evaluate](fiber) {
		const value = (0, this[args])();
		const cont = fiber.getCont(contA);
		return cont ? cont[contA](value, fiber) : fiber.yieldWith(exitSucceed(value));
	}
});
/** @internal */
const suspend$1 = /*#__PURE__*/ makePrimitive({
	op: "Suspend",
	[evaluate](_fiber) {
		return (0, this[args])();
	}
});
/** @internal */
const yieldNow = /*#__PURE__*/ (/* @__PURE__ */ makePrimitive({
	op: "Yield",
	[evaluate](fiber) {
		return fiber.yieldNow(exitVoid, this["~effect/Effect/args"] ?? 0);
	}
}))(0);
/** @internal */
const succeedNone$1 = /*#__PURE__*/ succeed$3(/*#__PURE__*/ none$1());
/** @internal */
const failCauseSync$1 = (evaluate) => suspend$1(() => failCause$1(evaluate()));
/** @internal */
const die$2 = (defect) => exitDie(defect);
/** @internal */
const void_$1 = /*#__PURE__*/ succeed$3(void 0);
const callbackOptions = /*#__PURE__*/ function() {
	const Proto = /*#__PURE__*/ makePrimitiveProto({
		op: "Async",
		[evaluate](fiber) {
			let resumed = false;
			let yielded = false;
			const controller = this.withSignal ? new AbortController() : void 0;
			const onCancel = this.register.call(fiber.cache.scheduler, (effect) => {
				if (resumed) return;
				resumed = true;
				if (yielded) fiber.evaluate(effect);
				else yielded = effect;
			}, controller?.signal);
			if (yielded !== false) return yielded;
			yielded = true;
			fiber.yieldWith(() => {
				resumed = true;
			});
			if (controller === void 0 && onCancel === void 0) return Yield;
			fiber._stack.push(asyncFinalizer(() => {
				resumed = true;
				controller?.abort();
				return onCancel ?? exitVoid;
			}));
			return Yield;
		}
	});
	const AsyncImpl = function(register, withSignal) {
		this.register = register;
		this.withSignal = withSignal;
	};
	AsyncImpl.prototype = Proto;
	return function(register, withSignal) {
		return new AsyncImpl(register, withSignal);
	};
}();
const asyncFinalizer = /*#__PURE__*/ makePrimitive({
	op: "AsyncFinalizer",
	[contAll](fiber) {
		if (fiber.interruptible) {
			fiber.interruptible = false;
			fiber._stack.push(setInterruptibleTrue);
		}
	},
	[contE](cause, _fiber) {
		return hasInterrupts(cause) ? flatMap$1(combineFinalizerCause(exitFailCause(cause), this[args]()), () => failCause$1(cause)) : failCause$1(cause);
	}
});
/** @internal */
const callback = (register) => callbackOptions(register, register.length >= 2);
/** @internal */
const never = /*#__PURE__*/ callback(constVoid);
const fnBody = (bodyOrOptions, pipeables) => typeof bodyOrOptions === "function" ? bodyOrOptions : pipeables.shift().bind(bodyOrOptions.self);
const defineFunctionLength = (length, fn) => Object.defineProperty(fn, "length", {
	value: length,
	configurable: true
});
const fnStackCleaner = /*#__PURE__*/ makeStackCleaner(2);
/** @internal */
const fn$1 = function() {
	const nameFirst = typeof arguments[0] === "string";
	const name = nameFirst ? arguments[0] : "Effect.fn";
	const spanOptions = nameFirst ? arguments[1] : void 0;
	const prevLimit = getStackTraceLimit();
	let defError;
	if (prevLimit !== 0) {
		setStackTraceLimit(2);
		defError = new globalThis.Error();
		setStackTraceLimit(prevLimit);
	}
	if (nameFirst) return (body, ...pipeables) => makeFn(name, body, defError, pipeables, nameFirst, spanOptions);
	return makeFn(name, arguments[0], defError, Array.prototype.slice.call(arguments, 1), nameFirst, spanOptions);
};
const makeFn = (name, bodyOrOptions, defError, pipeables, addSpan, spanOptions) => {
	const body = fnBody(bodyOrOptions, pipeables);
	const definitionName = `${name} (definition)`;
	const definitionStack = defError ? fnStackCleaner(() => defError.stack) : constUndefined;
	const makeCallFrame = (callError) => (prev) => ({
		name,
		stack: callError ? fnStackCleaner(() => callError.stack) : constUndefined,
		parent: {
			name: definitionName,
			stack: definitionStack,
			parent: prev
		}
	});
	return defineFunctionLength(body.length, function(...args) {
		let result = suspend$1(() => {
			const iter = body.apply(this, arguments);
			return isEffect(iter) ? iter : fromIteratorUnsafe(iter);
		});
		for (let i = 0; i < pipeables.length; i++) result = pipeables[i](result, ...args);
		if (!isEffect(result)) return result;
		const prevLimit = getStackTraceLimit();
		let callError;
		if (prevLimit !== 0) {
			setStackTraceLimit(2);
			callError = new globalThis.Error();
			setStackTraceLimit(prevLimit);
		}
		return updateService(addSpan ? useSpan(name, spanOptions, (span) => provideParentSpan(result, span)) : result, CurrentStackFrame, makeCallFrame(callError));
	});
};
/** @internal */
const fnUntracedEager$1 = (bodyOrOptions, ...pipeables) => {
	const body = fnBody(bodyOrOptions, pipeables);
	return defineFunctionLength(body.length, pipeables.length === 0 ? function() {
		return fromIteratorEagerUnsafe(() => body.apply(this, arguments));
	} : function() {
		let effect = fromIteratorEagerUnsafe(() => body.apply(this, arguments));
		for (const pipeable of pipeables) effect = pipeable(effect, ...arguments);
		return effect;
	});
};
const fromIteratorEagerUnsafe = (evaluate) => {
	try {
		const iterator = evaluate();
		let value = void 0;
		while (true) {
			const state = iterator.next(value);
			if (state.done) return succeed$3(state.value);
			const primitive = state.value;
			if (primitive && primitive._tag === "Success") {
				value = primitive.value;
				continue;
			} else if (primitive && primitive._tag === "Failure") return state.value;
			else {
				let isFirstExecution = true;
				return suspend$1(() => {
					if (isFirstExecution) {
						isFirstExecution = false;
						return flatMap$1(state.value, (value) => fromIteratorUnsafe(iterator, value));
					} else return suspend$1(() => fromIteratorUnsafe(evaluate()));
				});
			}
		}
	} catch (error) {
		return die$2(error);
	}
};
const fromIteratorUnsafe = /*#__PURE__*/ function() {
	const Proto = /*#__PURE__*/ makePrimitiveProto({
		op: "Iterator",
		[contA](value, fiber) {
			const iter = this.iterator;
			while (true) {
				const state = iter.next(value);
				if (state.done) return succeed$3(state.value);
				if (!effectIsExit(state.value)) {
					fiber._stack.push(this);
					return state.value;
				} else if (state.value._tag === "Failure") return state.value;
				value = state.value.value;
			}
		},
		[evaluate](fiber) {
			return this[contA](this.initial, fiber);
		}
	});
	const IteratorImpl = function(iterator, initial) {
		this.iterator = iterator;
		this.initial = initial;
	};
	IteratorImpl.prototype = Proto;
	return function(iterator, initial) {
		return new IteratorImpl(iterator, initial);
	};
}();
const evaluateCont = function(fiber) {
	fiber._stack.push(this);
	return this[args];
};
const OnSuccessProto = /*#__PURE__*/ makePrimitiveProto({
	op: "OnSuccess",
	[evaluate]: evaluateCont
});
const ContImpl = function(self, cont, payload) {
	this[args] = self;
	this[contA] = cont;
	this.payload = payload;
};
ContImpl.prototype = OnSuccessProto;
const returnPayload = function() {
	return this.payload;
};
const continuationMarksStack = /*#__PURE__*/ (() => {
	const limit = /*#__PURE__*/ getStackTraceLimit();
	if (limit === 0) return false;
	const marker = "~effect/Effect/stackProbe";
	const probe = { [marker]: function stackProbe() {
		return /* @__PURE__ */ new Error();
	} };
	setStackTraceLimit(1);
	const error = /*#__PURE__*/ probe[marker]();
	setStackTraceLimit(limit);
	return error.stack?.includes("[as " + marker + "]") === true;
})();
const mapCont = function(value, fiber) {
	const f = this.payload;
	return fiber.succeedWith(continuationMarksStack ? f(value) : internalCall(() => f(value)));
};
const andThenCont = function(value) {
	return (0, this.payload)(value);
};
/** @internal */
const asVoid = (self) => new ContImpl(self, returnPayload, exitVoid);
/** @internal */
const flatMap$1 = /*#__PURE__*/ dual(2, (self, f) => new ContImpl(self, andThenCont, f));
/** @internal */
const effectIsExit = (effect) => effect[ExitTypeId] !== void 0;
/** @internal */
const flatMapEager$1 = /*#__PURE__*/ dual(2, (self, f) => {
	if (effectIsExit(self)) return self._tag === "Success" ? f(self.value) : self;
	return flatMap$1(self, f);
});
/** @internal */
const map$1 = /*#__PURE__*/ dual(2, (self, f) => new ContImpl(self, mapCont, f));
/** @internal */
const mapEager$1 = /*#__PURE__*/ dual(2, (self, f) => effectIsExit(self) ? exitMap(self, f) : map$1(self, f));
/** @internal */
const mapBothEager$1 = /*#__PURE__*/ dual(2, (self, options) => effectIsExit(self) ? exitMapBoth(self, options) : mapBoth(self, options));
/** @internal */
const exitIsSuccess = (self) => self._tag === "Success";
/** @internal */
const exitVoid = /*#__PURE__*/ exitSucceed(void 0);
/** @internal */
const exitMap = /*#__PURE__*/ dual(2, (self, f) => self._tag === "Success" ? exitSucceed(f(self.value)) : self);
/** @internal */
const exitMapBoth = /*#__PURE__*/ dual(2, (self, options) => {
	if (self._tag === "Success") return exitSucceed(options.onSuccess(self.value));
	return exitFailCause(causeMap(self.cause, options.onFailure));
});
/** @internal */
const updateContext$1 = /*#__PURE__*/ dual(2, (self, f) => withFiber((fiber) => {
	const prevContext = fiber.context;
	const nextContext = f(prevContext);
	if (prevContext === nextContext) return self;
	fiber.setContext(nextContext);
	onExitUnsafe(fiber, () => {
		fiber.setContext(prevContext);
	});
	return self;
}));
/** @internal */
const updateService = /*#__PURE__*/ dual(3, (self, service, f) => updateContext$1(self, (s) => {
	const prev = getUnsafe(s, service);
	const next = f(prev);
	if (prev === next) return s;
	return add(s, service, next);
}));
/** @internal */
const provideService = function() {
	if (arguments.length === 1) return dual(2, (self, impl) => provideServiceImpl(self, arguments[0], impl));
	return dual(3, (self, service, impl) => provideServiceImpl(self, service, impl)).apply(this, arguments);
};
const provideServiceImpl = (self, service, implementation) => updateContext$1(self, add(service, implementation));
/** @internal */
const catchCause$1 = /*#__PURE__*/ dual(2, (self, f) => new OnFailureImpl(self, f.length !== 1 ? (cause) => f(cause) : f));
const OnFailureProto = /*#__PURE__*/ makePrimitiveProto({
	op: "OnFailure",
	[evaluate]: evaluateCont
});
const OnFailureImpl = function(self, f) {
	this[args] = self;
	this[contE] = f;
};
OnFailureImpl.prototype = OnFailureProto;
/** @internal */
const mapBoth = /*#__PURE__*/ dual(2, (self, options) => matchCauseEffect(self, {
	onFailure: (cause) => failCause$1(causeMap(cause, options.onFailure)),
	onSuccess: (a) => sync$1(() => options.onSuccess(a))
}));
/** @internal */
const matchCauseEffect = /*#__PURE__*/ dual(2, (self, options) => new OnSuccessAndFailureImpl(self, options.onSuccess.length !== 1 ? (a) => options.onSuccess(a) : options.onSuccess, options.onFailure.length !== 1 ? (cause) => options.onFailure(cause) : options.onFailure));
const OnSuccessAndFailureProto = /*#__PURE__*/ makePrimitiveProto({
	op: "OnSuccessAndFailure",
	[evaluate]: evaluateCont
});
const OnSuccessAndFailureImpl = function(self, onSuccess, onFailure) {
	this[args] = self;
	this[contA] = onSuccess;
	this[contE] = onFailure;
};
OnSuccessAndFailureImpl.prototype = OnSuccessAndFailureProto;
/** @internal */
const exit$1 = (self) => effectIsExit(self) ? exitSucceed(self) : exitPrimitive(self);
const exitPrimitive = /*#__PURE__*/ makePrimitive({
	op: "Exit",
	[evaluate](fiber) {
		fiber._stack.push(this);
		return this[args];
	},
	[contA](value, fiber, exit) {
		return fiber.succeedWith(exit ?? exitSucceed(value));
	},
	[contE](cause, fiber, exit) {
		return fiber.succeedWith(exit ?? exitFailCause(cause));
	}
});
const combineFinalizerCause = (exit_, finalizer) => exitIsSuccess(exit_) ? finalizer : catchCause$1(finalizer, (cause) => failCause$1(causeElectDefects(causeCombine(exit_.cause, cause))));
const OnExitImpl = /*#__PURE__*/ function() {
	const Proto = /*#__PURE__*/ makePrimitiveProto({
		op: "OnExit",
		[evaluate](fiber) {
			fiber._stack.push(this);
			return this.effect;
		},
		[contAll](fiber) {
			if (fiber.interruptible && this.interruptible !== true) {
				fiber._stack.push(setInterruptibleTrue);
				fiber.interruptible = false;
			}
		},
		[contA](value, _, exit) {
			exit ??= exitSucceed(value);
			let eff;
			try {
				eff = this.onExit(exit);
			} catch (defect) {
				eff = exitDie(defect);
			}
			return eff ? flatMap$1(eff, (_) => exit) : exit;
		},
		[contE](cause, _, exit) {
			exit ??= exitFailCause(cause);
			let eff;
			try {
				eff = this.onExit(exit);
			} catch (defect) {
				eff = exitDie(defect);
			}
			return eff ? flatMap$1(combineFinalizerCause(exit, eff), (_) => exit) : exit;
		}
	});
	const OnExitImpl = function(effect, onExit, interruptible) {
		this.effect = effect;
		this.onExit = onExit;
		this.interruptible = interruptible;
	};
	OnExitImpl.prototype = Proto;
	return OnExitImpl;
}();
/**
* Pushes an exit finalizer for the current `withFiber` evaluation. Only call inside `withFiber`.
* @internal
*/
const onExitUnsafe = (fiber, f) => {
	fiber._stack.push(new OnExitImpl(void 0, f, void 0));
};
/** @internal */
const uninterruptible = (self) => withFiber((fiber) => {
	if (!fiber.interruptible) return self;
	fiber.interruptible = false;
	fiber._stack.push(setInterruptibleTrue);
	return self;
});
const setInterruptibleTrue = /*#__PURE__*/ (/* @__PURE__ */ makePrimitive({
	op: "SetInterruptible",
	[contAll](fiber) {
		fiber.interruptible = this[args];
		if (fiber._interruptedCause && fiber.interruptible) return () => failCause$1(fiber._interruptedCause);
	}
}))(true);
/** @internal */
const resolveConcurrency = (concurrency) => concurrency === "unbounded" ? Number.POSITIVE_INFINITY : Math.max(1, concurrency ?? 1);
/** @internal */
const iterateEager = () => (options) => {
	const onItem = options.onItem;
	const step = options.step;
	const resumeSequential = (state, items, index, end, effect) => flatMap$1(exit$1(effect), (itemExit) => step(state, items[index], itemExit, index) ?? runSequential(state, items, index + 1, end) ?? void_$1);
	const runSequential = (state, items, index = 0, end = items.length) => {
		for (; index < end; index++) {
			const item = items[index];
			const effect = onItem(state, item, index);
			if (!effectIsExit(effect)) return resumeSequential(state, items, index, end, effect);
			const terminal = step(state, item, effect, index);
			if (terminal) return terminal._tag === "Failure" ? terminal : void 0;
		}
	};
	return runSequential;
};
const iterateConcurrentImpl = (options) => {
	const onItem = options.onItem;
	const step = options.step;
	return (state, items, opts) => {
		let index = 0;
		const end = opts.end ?? items.length;
		const concurrency = opts.concurrency;
		let done = false;
		let parentFiber;
		let fibers;
		let resume;
		let terminal;
		let effect;
		const failDefect = (error) => {
			const defect = exitDie(error);
			terminal = defect;
			done = true;
			return fibers && fibers.size > 0 ? flatMap$1(uninterruptible(fiberInterruptAll(Array.from(fibers))), () => terminal ?? defect) : defect;
		};
		const go = () => {
			let paused = false;
			for (; !terminal && index < end; index++) {
				const item = items[index];
				const eff = effect ?? onItem(state, item, index);
				if (effectIsExit(eff)) {
					terminal = step(state, item, eff, index);
					if (terminal) break;
				} else if (!parentFiber) return callback((cb) => {
					parentFiber = getCurrentFiber();
					fibers = /* @__PURE__ */ new Set();
					effect = eff;
					resume = cb;
					let result;
					try {
						result = go();
					} catch (error) {
						return cb(failDefect(error));
					}
					if (result) return cb(result);
					return suspend$1(() => {
						terminal ??= exitVoid;
						return flatMap$1(fibers ? fiberInterruptAll(fibers) : void_$1, () => terminal?._tag === "Failure" ? terminal : void_$1);
					});
				});
				else {
					effect = void 0;
					const fiber = forkUnsafe(parentFiber, eff, true, true, "inherit");
					if (fiber._exit) {
						terminal = step(state, item, fiber._exit, index);
						if (terminal) break;
						continue;
					}
					fibers.add(fiber);
					const currentIndex = index;
					fiber.addObserver((exit) => {
						fibers.delete(fiber);
						try {
							if (terminal) {
								if (exit._tag === "Failure") {
									const reasons = exit.cause.reasons.filter((reason) => reason._tag !== "Interrupt");
									if (reasons.length > 0) {
										const cause = causeFromReasons(reasons);
										terminal = exitFailCause(terminal._tag === "Failure" ? causeElectDefects(causeCombine(terminal.cause, cause)) : cause);
									}
								}
							} else {
								const result = step(state, item, exit, currentIndex);
								if (result) {
									terminal = result;
									go();
								}
							}
							if (paused) {
								const eff = go();
								if (eff) resume(eff);
							} else if (done && fibers.size === 0) resume(terminal ?? void_$1);
						} catch (error) {
							resume(failDefect(error));
						}
					});
					if (fibers.size < concurrency) continue;
					paused = true;
					index++;
					return;
				}
			}
			done = true;
			if (terminal) {
				if (fibers && fibers.size > 0) {
					const annotations = fiberStackAnnotations(parentFiber);
					fibers.forEach((f) => f.interruptUnsafe(parentFiber.id, annotations));
					return;
				}
				if (resume || terminal._tag === "Failure") return terminal;
			} else if (resume) {
				if (!fibers) return exitVoid;
				else if (fibers.size === 0) resume(void_$1);
			}
		};
		return go();
	};
};
/** @internal */
const iterateConcurrent = () => (options) => iterateConcurrentImpl(options);
/** @internal */
const forkUnsafe = (parent, effect, immediate = false, daemon = false, uninterruptible = false) => {
	const parentRuntime = parent;
	const interruptible = uninterruptible === "inherit" ? parentRuntime.interruptible : !uninterruptible;
	const child = new FiberImpl(parentRuntime.context, interruptible);
	if (!daemon) {
		parentRuntime.children().add(child);
		child._parent = parentRuntime;
	}
	if (immediate) child.evaluate(effect);
	else {
		child._asyncContext = captureAsyncContext();
		let resumed = false;
		child.yieldWith(() => {
			resumed = true;
		});
		parentRuntime.currentDispatcher.scheduleTask(() => {
			if (resumed) return;
			child.evaluate(effect);
		}, 0);
	}
	return child;
};
const runFiber = (context, effect, options) => {
	const fiber = new FiberImpl(context, options?.uninterruptible !== true);
	fiber.evaluate(effect);
	if (!fiber._exit) {
		const signal = options?.signal;
		if (signal) {
			if (signal.aborted) fiber.interruptUnsafe();
			else {
				const abort = () => fiber.interruptUnsafe();
				signal.addEventListener("abort", abort, { once: true });
				fiber.addObserver(() => signal.removeEventListener("abort", abort));
			}
		}
		options?.onFiberStart?.(fiber);
	}
	return fiber;
};
/** @internal */
const runForkWith = (context) => (effect, options) => runFiber(options?.scheduler ? addUnsafe(context, SchedulerKey, options.scheduler) : context, effect, options);
/** @internal */
const runSyncExitWith = (context) => {
	const runFork = runForkWith(context);
	return (effect) => {
		if (effectIsExit(effect)) return effect;
		const scheduler = new MixedScheduler("sync");
		const fiber = runFork(effect, { scheduler });
		fiber._dispatcher?.flush();
		return fiber._exit ?? exitDie(new AsyncFiberError(fiber));
	};
};
/** @internal */
const runSyncExit$1 = /*#__PURE__*/ runSyncExitWith(/*#__PURE__*/ empty$1());
const bigint0$1 = /*#__PURE__*/ BigInt(0);
const NoopSpanProto = {
	_tag: "Span",
	spanId: "noop",
	traceId: "noop",
	sampled: false,
	status: {
		_tag: "Ended",
		startTime: bigint0$1,
		endTime: bigint0$1,
		exit: exitVoid
	},
	attributes: /*#__PURE__*/ new Map(),
	links: [],
	kind: "internal",
	attribute() {},
	event() {},
	end() {},
	addLinks() {}
};
/** @internal */
const noopSpan = (options) => Object.assign(Object.create(NoopSpanProto), options);
/** @internal */
const filterDisablePropagation = (span) => {
	if (!span) return none$1();
	return get(span.annotations, DisablePropagation) ? span._tag === "Span" ? filterDisablePropagation(getOrUndefined(span.parent)) : none$1() : some(span);
};
/** @internal */
const makeSpanUnsafe = (fiber, name, options) => {
	const disablePropagation = !fiber.cache.tracerEnabled || options?.annotations && get(options.annotations, DisablePropagation);
	const parent = options?.parent !== void 0 ? some(options.parent) : options?.root ? none$1() : filterDisablePropagation(fiber.cache.span);
	let span;
	if (disablePropagation) span = noopSpan({
		name,
		parent,
		annotations: add(options?.annotations ?? empty$1(), DisablePropagation, true)
	});
	else {
		const tracer = fiber.cache.tracer ?? nativeTracer;
		const clock = fiber.getRef(ClockRef);
		const timingEnabled = fiber.getRef(TracerTimingEnabled);
		const annotationsFromEnv = fiber.getRef(TracerSpanAnnotations);
		const linksFromEnv = fiber.getRef(TracerSpanLinks);
		const level = options?.level ?? fiber.getRef(CurrentTraceLevel);
		const links = options?.links !== void 0 ? [...linksFromEnv, ...options.links] : linksFromEnv.length === 0 ? [] : linksFromEnv.slice();
		span = tracer.span({
			name,
			parent,
			annotations: options?.annotations ?? empty$1(),
			links,
			startTime: timingEnabled ? clock.currentTimeNanosUnsafe() : bigint0$1,
			kind: options?.kind ?? "internal",
			root: options?.root ?? false,
			sampled: options?.sampled ?? (isSome(parent) && parent.value.sampled === false ? false : !isLogLevelGreaterThan(fiber.getRef(MinimumTraceLevel), level))
		});
		for (const key in annotationsFromEnv) span.attribute(key, annotationsFromEnv[key]);
		if (options?.attributes !== void 0) for (const key in options.attributes) span.attribute(key, options.attributes[key]);
	}
	return span;
};
/** @internal */
const endSpan = (span, exit, clock, timingEnabled) => sync$1(() => {
	if (span.status._tag === "Ended") return;
	span.end(timingEnabled ? clock.currentTimeNanosUnsafe() : bigint0$1, exit);
});
/** @internal */
const useSpan = (name, ...args) => {
	const options = args.length === 1 ? void 0 : args[0];
	const evaluate = args[args.length - 1];
	return withFiber((fiber) => {
		const span = makeSpanUnsafe(fiber, name, options);
		const clock = fiber.getRef(ClockRef);
		const timingEnabled = fiber.getRef(TracerTimingEnabled);
		onExitUnsafe(fiber, (exit) => endSpan(span, exit, clock, timingEnabled));
		return evaluate(span);
	});
};
const provideParentSpan = /*#__PURE__*/ provideService(ParentSpan);
/** @internal */
const ClockRef = /*#__PURE__*/ Reference("effect/Clock", { defaultValue: () => new ClockImpl() });
const MAX_TIMER_MILLIS = 2 ** 31 - 1;
var ClockImpl = class {
	currentTimeMillisUnsafe() {
		return Date.now();
	}
	currentTimeMillis = /*#__PURE__*/ sync$1(() => this.currentTimeMillisUnsafe());
	currentTimeNanosUnsafe() {
		return wallTimeNanos();
	}
	currentTimeNanos = /*#__PURE__*/ sync$1(() => this.currentTimeNanosUnsafe());
	monotonicTimeNanosUnsafe() {
		return monotonicNowNanos();
	}
	monotonicTimeNanos = /*#__PURE__*/ sync$1(() => this.monotonicTimeNanosUnsafe());
	sleep(duration) {
		return this.sleepMillis(toMillis(duration));
	}
	sleepMillis(millis) {
		if (millis <= 0) return yieldNow;
		else if (!Number.isFinite(millis)) return never;
		return callback((resume) => {
			const continuation = millis > MAX_TIMER_MILLIS ? this.sleepMillis(millis - MAX_TIMER_MILLIS) : void_$1;
			const handle = setTimeout(() => resume(continuation), Math.min(millis, MAX_TIMER_MILLIS));
			return sync$1(() => clearTimeout(handle));
		});
	}
};
const nanosPerMilli = /*#__PURE__*/ BigInt(1e6);
const monotonicNowNanos = /*#__PURE__*/ function() {
	const processHrtime = globalThis.process?.hrtime;
	if (typeof processHrtime?.bigint === "function") return () => processHrtime.bigint();
	if (typeof performance !== "undefined" && typeof performance.now === "function") return () => BigInt(Math.round(performance.now() * 1e6));
	let previous = /*#__PURE__*/ BigInt(0);
	return () => {
		const current = BigInt(Date.now()) * nanosPerMilli;
		if (current > previous) previous = current;
		return previous;
	};
}();
const wallTimeNanos = /*#__PURE__*/ function() {
	const reanchorThresholdNanos = /*#__PURE__*/ BigInt(1e9);
	let origin;
	return () => {
		const monotonic = monotonicNowNanos();
		const wall = BigInt(Date.now()) * nanosPerMilli;
		if (origin === void 0) origin = wall - monotonic;
		else {
			const projected = origin + monotonic;
			if ((wall > projected ? wall - projected : projected - wall) > reanchorThresholdNanos) origin = wall - monotonic;
		}
		return origin + monotonic;
	};
}();
/** @internal */
const AsyncFiberErrorTypeId = "~effect/Cause/AsyncFiberError";
/** @internal */
var AsyncFiberError = class extends (/*#__PURE__*/ TaggedError$1("AsyncFiberError")) {
	[AsyncFiberErrorTypeId] = AsyncFiberErrorTypeId;
	constructor(fiber) {
		super({
			message: "An asynchronous Effect was executed with Effect.runSync",
			fiber
		});
	}
};
/** @internal */
const logLevelToOrder = (level) => {
	switch (level) {
		case "All": return Number.MIN_SAFE_INTEGER;
		case "Fatal": return 5e4;
		case "Error": return 4e4;
		case "Warn": return 3e4;
		case "Info": return 2e4;
		case "Debug": return 1e4;
		case "Trace": return 0;
		case "None": return Number.MAX_SAFE_INTEGER;
	}
};
/** @internal */
const isLogLevelGreaterThan = /*#__PURE__*/ isGreaterThan$1(/* @__PURE__ */ mapInput(Number$4, logLevelToOrder));
const colors = {
	bold: "1",
	red: "31",
	green: "32",
	yellow: "33",
	blue: "34",
	cyan: "36",
	white: "37",
	gray: "90",
	black: "30",
	bgBrightRed: "101"
};
colors.gray, colors.blue, colors.green, colors.yellow, colors.red, colors.bgBrightRed, colors.black;
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/Cause.js
/**
* Narrows a `Reason` to `Fail`.
*
* **When to use**
*
* Use as a predicate for `Array.filter` to pick out typed `Fail` reasons when
* iterating over `cause.reasons`.
*
* **Example** (Filtering fail reasons)
*
* ```ts import.meta.vitest
* import { Cause } from "effect"
*
* const cause = Cause.fail("error")
* const fails = cause.reasons.filter(Cause.isFailReason)
* fails[0].error // => "error"
* ```
*
* @see {@link isDieReason} — narrow to `Die`
* @see {@link isInterruptReason} — narrow to `Interrupt`
*
* @stability stable
* @category guards
* @since 4.0.0
*/
const isFailReason = isFailReason$1;
/**
* Creates a `Cause` containing a single `Die` reason with the
* given defect.
*
* **When to use**
*
* Use to construct a cause from an untyped defect or unexpected thrown value.
*
* **Example** (Creating a die cause)
*
* ```ts import.meta.vitest
* import { Cause } from "effect"
*
* Cause.die("Unexpected") // => Cause.fromReasons([Cause.makeDieReason("Unexpected")])
* ```
*
* @see {@link fail} — for typed errors
* @see {@link interrupt} — for fiber interruptions
*
* @stability stable
* @category constructors
* @since 2.0.0
*/
const die$1 = causeDie;
/**
* Transforms the typed error values inside a `Cause` using the
* provided function. Only `Fail` reasons are affected; `Die` and `Interrupt`
* reasons pass through unchanged.
*
* **When to use**
*
* Use to transform expected typed failures while preserving defects and
* interruptions unchanged.
*
* **Details**
*
* If at least one `Fail` reason exists, this returns a new `Cause`
* containing the mapped failures. If the cause has no `Fail` reasons, the
* original cause is returned unchanged.
*
* **Example** (Mapping errors to uppercase)
*
* ```ts import.meta.vitest
* import { Cause } from "effect"
*
* const cause = Cause.fail("error")
* const mapped = Cause.map(cause, (e) => e.toUpperCase())
* const reason = mapped.reasons[0]
* if (Cause.isFailReason(reason)) {
*   reason.error // => "ERROR"
* }
* ```
*
* @stability stable
* @category mapping
* @since 2.0.0
*/
const map = causeMap;
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/Exit.js
/**
* Creates a successful Exit containing the given value.
*
* **When to use**
*
* Use when you need an Exit that contains a known success value.
*
* **Details**
*
* Returns a `Success<A>` with the provided value. Does not perform any
* computation.
*
* **Example** (Creating a successful Exit)
*
* ```ts import.meta.vitest
* import { Exit } from "effect"
*
* Exit.succeed(42) // => Exit.succeed(42)
* ```
*
* @see {@link fail} to create a failed Exit
* @see {@link void_ void} for a pre-allocated success with no value
*
* @stability stable
* @category constructors
* @since 2.0.0
*/
const succeed$2 = exitSucceed;
/**
* Creates a failed Exit from a Cause.
*
* **When to use**
*
* Use when you already have a `Cause<E>` and want to wrap it in an Exit
* for advanced error handling where you need full control over the Cause
* structure.
*
* **Details**
*
* Returns a `Failure<never, E>`. If you only have an error value, use
* {@link fail} instead.
*
* **Example** (Creating a failed Exit from a Cause)
*
* ```ts import.meta.vitest
* import { Cause, Exit } from "effect"
*
* Exit.failCause(Cause.fail("Something went wrong")) // => Exit.fail("Something went wrong")
* ```
*
* @see {@link fail} to create a Failure from a plain error value
* @see {@link die} to create a Failure from a defect
*
* @stability stable
* @category constructors
* @since 2.0.0
*/
const failCause = exitFailCause;
/**
* Creates a failed Exit from a typed error value.
*
* **When to use**
*
* Use when you need to represent an expected typed failure as an `Exit`.
*
* **Details**
*
* The error is wrapped in a `Cause.Fail` internally.
*
* Returns a `Failure<never, E>`.
*
* **Example** (Creating a failed Exit)
*
* ```ts import.meta.vitest
* import { Exit } from "effect"
*
* Exit.fail("Something went wrong") // => Exit.fail("Something went wrong")
* ```
*
* @see {@link succeed} to create a successful Exit
* @see {@link die} to create a Failure from an unexpected defect
* @see {@link failCause} to create a Failure from a full Cause
*
* @stability stable
* @category constructors
* @since 2.0.0
*/
const fail$2 = exitFail;
const void_ = exitVoid;
/**
* Checks whether an Exit is a Success.
*
* **When to use**
*
* Use as a type guard to narrow `Exit<A, E>` to `Success<A, E>` and access the
* `value` property.
*
* **Example** (Narrowing to success)
*
* ```ts import.meta.vitest
* import { Exit } from "effect"
*
* const exit = Exit.succeed(42)
*
* if (Exit.isSuccess(exit)) {
*   exit.value // => 42
* }
* ```
*
* @see {@link isFailure} for the opposite check
* @see {@link match} for exhaustive pattern matching
*
* @stability stable
* @category guards
* @since 2.0.0
*/
const isSuccess = exitIsSuccess;
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/internal/dateTime.js
/** @internal */
const TypeId$12 = "~effect/DateTime";
/** @internal */
const TimeZoneTypeId = "~effect/DateTime/TimeZone";
const Proto$4 = {
	[TypeId$12]: TypeId$12,
	pipe() {
		return pipeArguments(this, arguments);
	},
	[NodeInspectSymbol]() {
		return this.toString();
	},
	toJSON() {
		return toDateUtc$1(this).toJSON();
	}
};
const ProtoUtc = {
	...Proto$4,
	_tag: "Utc",
	[symbol$1]() {
		return number$1(this.epochMilliseconds);
	},
	[symbol](that) {
		return isDateTime$1(that) && that._tag === "Utc" && this.epochMilliseconds === that.epochMilliseconds;
	},
	toString() {
		return `DateTime.Utc(${toDateUtc$1(this).toJSON()})`;
	}
};
const ProtoZoned = {
	...Proto$4,
	_tag: "Zoned",
	[symbol$1]() {
		return combine(number$1(this.epochMilliseconds))(hash(this.zone));
	},
	[symbol](that) {
		return isDateTime$1(that) && that._tag === "Zoned" && this.epochMilliseconds === that.epochMilliseconds && equals$1(this.zone, that.zone);
	},
	toString() {
		return `DateTime.Zoned(${formatIsoZoned(this)})`;
	}
};
const ProtoTimeZone = {
	[TimeZoneTypeId]: TimeZoneTypeId,
	[NodeInspectSymbol]() {
		return this.toString();
	}
};
({ ...ProtoTimeZone });
({ ...ProtoTimeZone });
const cacheSlot = {
	value: void 0,
	enumerable: false,
	writable: true
};
const sealedCaches = /*#__PURE__*/ new WeakMap();
const cacheAccessor = (key, slots) => ({
	get() {
		return Object.isExtensible(this) ? void 0 : sealedCaches.get(this)?.[key];
	},
	set(value) {
		if (Object.isExtensible(this)) {
			for (const slot of slots) Object.defineProperty(this, slot, cacheSlot);
			this[key] = value;
		} else {
			let caches = sealedCaches.get(this);
			if (caches === void 0) {
				caches = {};
				sealedCaches.set(this, caches);
			}
			caches[key] = value;
		}
	}
});
const zonedSlots = [
	"partsUtc",
	"adjustedEpochMilliseconds",
	"partsAdjusted"
];
Object.defineProperty(ProtoUtc, "partsUtc", cacheAccessor("partsUtc", ["partsUtc"]));
Object.defineProperties(ProtoZoned, {
	partsUtc: cacheAccessor("partsUtc", zonedSlots),
	adjustedEpochMilliseconds: cacheAccessor("adjustedEpochMilliseconds", zonedSlots),
	partsAdjusted: cacheAccessor("partsAdjusted", zonedSlots)
});
/** @internal */
const isDateTime$1 = (u) => hasProperty(u, TypeId$12);
/** @internal */
const toDateUtc$1 = (self) => new Date(self.epochMilliseconds);
/** @internal */
const toDate = (self) => {
	if (self._tag === "Utc") return new Date(self.epochMilliseconds);
	else if (self.zone._tag === "Offset") return new Date(self.epochMilliseconds + self.zone.offset);
	else if (self.adjustedEpochMilliseconds !== void 0) return new Date(self.adjustedEpochMilliseconds);
	let bc = false;
	const parts = self.zone.format.formatToParts(self.epochMilliseconds).filter((_) => {
		if (_.type === "era") {
			bc = _.value === "BC";
			return false;
		}
		return _.type !== "literal";
	});
	const year = Number(parts[2].value);
	const date = /* @__PURE__ */ new Date(0);
	date.setUTCFullYear(bc ? 1 - year : year, Number(parts[0].value) - 1, Number(parts[1].value));
	date.setUTCHours(Number(parts[3].value), Number(parts[4].value), Number(parts[5].value), parts[6]?.type === "fractionalSecond" ? Number(parts[6].value) : (self.epochMilliseconds % 1e3 + 1e3) % 1e3);
	self.adjustedEpochMilliseconds = date.getTime();
	return date;
};
/** @internal */
const zonedOffset = (self) => {
	return toDate(self).getTime() - toEpochMillis$1(self);
};
const offsetToString = (offset) => {
	const abs = Math.abs(offset);
	let hours = Math.floor(abs / 36e5);
	let minutes = Math.round(abs % 36e5 / 6e4);
	if (minutes === 60) {
		hours += 1;
		minutes = 0;
	}
	return `${offset < 0 ? "-" : "+"}${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
};
/** @internal */
const zonedOffsetIso = (self) => offsetToString(zonedOffset(self));
/** @internal */
const toEpochMillis$1 = (self) => self.epochMilliseconds;
/** @internal */
const formatIsoOffset = (self) => {
	const date = toDate(self);
	return self._tag === "Utc" ? date.toISOString() : `${date.toISOString().slice(0, -1)}${zonedOffsetIso(self)}`;
};
/** @internal */
const formatIsoZoned = (self) => self.zone._tag === "Offset" ? formatIsoOffset(self) : `${formatIsoOffset(self)}[${self.zone.id}]`;
globalThis.String;
/**
* Creates an `Effect` that always succeeds with a given value.
*
* **When to use**
*
* Use when an effect should complete successfully with a specific value without any errors
* or external dependencies.
*
* **Example** (Creating a successful effect)
*
* ```ts import.meta.vitest
* import { Effect } from "effect"
*
* // Creating an effect that represents a successful scenario
* //
* //      ┌─── Effect<number, never, never>
* //      ▼
* const success = Effect.succeed(42)
* Effect.runSync(success) // => 42
* ```
*
* @see {@link fail} to create an effect that represents a failure.
* @stability stable
* @category constructors
* @since 2.0.0
*/
const succeed$1 = succeed$3;
/**
* Returns an effect which succeeds with `None`.
*
* **Example** (Succeeding with Option.none)
*
* ```ts import.meta.vitest
* import { Effect, Option } from "effect"
*
* const program = Effect.succeedNone
*
* Effect.runSync(program) // => Option.none()
* ```
*
* @stability stable
* @category constructors
* @since 2.0.0
*/
const succeedNone = succeedNone$1;
/**
* Creates an `Effect` lazily, delaying construction until it is needed.
*
* **When to use**
*
* Use when you need to defer the evaluation of an effect until it is required.
*
* **Details**
*
* `suspend` takes a thunk that represents an effect and delays creating it
* until the suspended effect is evaluated. This is useful for optimizing
* expensive computations, managing circular dependencies such as recursive
* functions, and helping TypeScript unify return types when branches construct
* different effects. Any side effects or scoped captures inside the thunk are
* re-executed on each invocation.
*
* **Gotchas**
*
* If the thunk throws, the thrown value is treated as a defect, not as a typed
* failure. Use `Effect.try` when a throw should become a typed failure.
*
* **Example** (Lazily evaluating side effects)
*
* ```ts import.meta.vitest
* import { Effect } from "effect"
*
* let i = 0
*
* const bad = Effect.succeed(i++)
*
* const good = Effect.suspend(() => Effect.succeed(i++))
*
* Effect.runSync(bad) // => 0
* Effect.runSync(bad) // => 0
*
* Effect.runSync(good) // => 1
* Effect.runSync(good) // => 2
* ```
*
* **Example** (Suspending recursive Fibonacci evaluation)
*
* ```ts import.meta.vitest
* import { Effect } from "effect"
*
* const blowsUp = (n: number): Effect.Effect<number> =>
*   n < 2
*     ? Effect.succeed(1)
*     : Effect.zipWith(blowsUp(n - 1), blowsUp(n - 2), (a, b) => a + b)
*
* // console.log(Effect.runSync(blowsUp(32)))
* // crash: JavaScript heap out of memory
*
* const allGood = (n: number): Effect.Effect<number> =>
*   n < 2
*     ? Effect.succeed(1)
*     : Effect.zipWith(
*         Effect.suspend(() => allGood(n - 1)),
*         Effect.suspend(() => allGood(n - 2)),
*         (a, b) => a + b
*       )
*
* Effect.runSync(allGood(16)) // => 1597
* ```
*
* **Example** (Helping TypeScript infer recursive effect types)
*
* ```ts import.meta.vitest
* import { Effect } from "effect"
*
* //   Without suspend, TypeScript may struggle with type inference.
* //   Inferred type:
* //     (a: number, b: number) =>
* //       Effect<never, Error, never> | Effect<number, never, never>
* const withoutSuspend = (a: number, b: number) =>
*   b === 0
*     ? Effect.fail(new Error("Cannot divide by zero"))
*     : Effect.succeed(a / b)
*
* //   Using suspend to unify return types.
* //   Inferred type:
* //     (a: number, b: number) => Effect<number, Error, never>
* const withSuspend = (a: number, b: number) =>
*   Effect.suspend(() =>
*     b === 0
*       ? Effect.fail(new Error("Cannot divide by zero"))
*       : Effect.succeed(a / b)
*   )
*
* Effect.runSync(withSuspend(6, 2)) // => 3
* ```
*
* @stability stable
* @category constructors
* @since 2.0.0
*/
const suspend = suspend$1;
/**
* Creates an `Effect` that represents a synchronous side-effectful computation.
*
* **When to use**
*
* Use when you need to wrap a synchronous side-effectful operation that is not
* expected to throw.
*
* **Details**
*
* The provided function is evaluated lazily when the effect runs.
*
* **Gotchas**
*
* The function must not throw. If it throws, the thrown value is treated as a
* defect, not as a typed failure. Use `try` when throwing is expected.
*
* **Example** (Capturing synchronous logging in an Effect)
*
* ```ts import.meta.vitest
* import { Effect } from "effect"
* const output: Array<unknown> = []
*
* const log = (message: string) =>
*   Effect.sync(() => {
*     void output.push(message) // side effect
*   })
*
* //      ┌─── Effect<void, never, never>
* //      ▼
* const program = log("Hello, World!")
* Effect.runSync(program)
* output // => ["Hello, World!"]
* ```
*
* @see {@link try_ | try} for a version that can handle failures.
* @stability stable
* @category constructors
* @since 2.0.0
*/
const sync = sync$1;
/**
* Creates an `Effect` that represents a recoverable error.
*
* **When to use**
*
* Use to explicitly signal a recoverable error in an `Effect`.
*
* **Details**
*
* The error keeps propagating unless it is handled. You can handle tagged
* errors with functions like {@link catchTag} or {@link catchTags}.
*
* **Example** (Creating a failed effect)
*
* ```ts import.meta.vitest
* import { Data, Effect } from "effect"
*
* class OperationFailedError extends Data.TaggedError("OperationFailedError")<{}> {}
*
* //      ┌─── Effect<never, OperationFailedError, never>
* //      ▼
* const failure = Effect.fail(
*   new OperationFailedError()
* )
* Effect.runSync(Effect.flip(failure))._tag // => "OperationFailedError"
* ```
*
* @see {@link succeed} to create an effect that represents a successful value.
* @stability stable
* @category constructors
* @since 2.0.0
*/
const fail$1 = fail$3;
/**
* Creates an `Effect` that represents a failure with a `Cause` computed lazily.
*
* **When to use**
*
* Use to defer computing a full `Cause` until the effect is run.
*
* **Details**
*
* The cause-producing function is evaluated each time the effect is executed.
*
* **Example** (Lazily creating a Cause)
*
* ```ts import.meta.vitest
* import { Cause, Effect } from "effect"
*
* const program = Effect.failCauseSync(() =>
*   Cause.fail("Error computed at runtime")
* )
*
* Effect.runSync(Effect.flip(program)) // => "Error computed at runtime"
* ```
*
* @stability stable
* @category constructors
* @since 2.0.0
*/
const failCauseSync = failCauseSync$1;
/**
* Creates an effect that terminates a fiber with a specified error.
*
* **When to use**
*
* Use when you need an `Effect` to report an unrecoverable defect instead of a
* typed error.
*
* **Details**
*
* The `die` function is used to signal a defect, which represents a critical
* and unexpected error in the code. When invoked, it produces an effect that
* does not handle the error and instead terminates the fiber.
*
* The error channel of the resulting effect is of type `never`, indicating that
* it cannot recover from this failure.
*
* **Example** (Failing on division by zero)
*
* ```ts import.meta.vitest
* import { Effect, Exit } from "effect"
*
* const defect = new Error("Cannot divide by zero")
* const divide = (a: number, b: number) =>
*   b === 0
*     ? Effect.die(defect)
*     : Effect.succeed(a / b)
*
* //      ┌─── Effect<number, never, never>
* //      ▼
* const program = divide(1, 0)
*
* Effect.runSyncExit(program) // => Exit.die(defect)
* ```
*
* @stability stable
* @category constructors
* @since 2.0.0
*/
const die = die$2;
/**
* Chains effects to produce new `Effect` instances, useful for combining
* operations that depend on previous results.
*
* **When to use**
*
* Use when you need to chain multiple effects, ensuring that each
* step produces a new `Effect` while flattening any nested effects that may
* occur.
*
* **Details**
*
* `flatMap` lets you sequence effects so that the result of one effect can be
* used in the next step. It is similar to `flatMap` used with arrays but works
* specifically with `Effect` instances, allowing you to avoid deeply nested
* effect structures.
*
* Since effects are immutable, `flatMap` always returns a new effect instead of
* changing the original one.
*
* **Example** (Choosing flatMap syntax variants)
*
* ```ts import.meta.vitest
* import { Effect, pipe } from "effect"
* const output: Array<unknown> = []
*
* const myEffect = Effect.succeed(1)
* const transformation = (n: number) => Effect.succeed(n + 1)
*
* const flatMappedWithPipe = pipe(myEffect, Effect.flatMap(transformation))
* const flatMappedWithDataFirst = Effect.flatMap(myEffect, transformation)
* const flatMappedWithMethod = myEffect.pipe(Effect.flatMap(transformation))
*
* void output.push(Effect.runSync(Effect.all([
*   flatMappedWithPipe,
*   flatMappedWithDataFirst,
*   flatMappedWithMethod
* ])))
* output // => [[2, 2, 2]]
* ```
*
* **Example** (Sequencing dependent effects)
*
* ```ts import.meta.vitest
* import { Data, Effect, pipe } from "effect"
*
* class DiscountRateError extends Data.TaggedError("DiscountRateError")<{}> {}
*
* // Function to apply a discount safely to a transaction amount
* const applyDiscount = (
*   total: number,
*   discountRate: number
* ): Effect.Effect<number, DiscountRateError> =>
*   discountRate === 0
*     ? Effect.fail(new DiscountRateError())
*     : Effect.succeed(total - (total * discountRate) / 100)
*
* // Simulated asynchronous task to fetch a transaction amount from database
* const fetchTransactionAmount = Effect.promise(() => Promise.resolve(100))
*
* // Chaining the fetch and discount application using `flatMap`
* const finalAmount = pipe(
*   fetchTransactionAmount,
*   Effect.flatMap((amount) => applyDiscount(amount, 5))
* )
*
* await Effect.runPromise(finalAmount) // => 95
* ```
*
* @see {@link tap} for a version that ignores the result of the effect.
* @stability stable
* @category sequencing
* @since 2.0.0
*/
const flatMap = flatMap$1;
/**
* Transforms an effect to encapsulate both failure and success using the `Exit`
* data type.
*
* **When to use**
*
* Use when you need to inspect the full outcome, including typed failures, defects,
* and interruptions.
*
* **Details**
*
* `exit` wraps an effect's success or failure inside an `Exit` type, allowing
* you to handle both cases explicitly.
*
* If the running fiber is interrupted in an interruptible region, `exit`
* does not turn that interruption into an `Exit` value.
*
* **Example** (Capturing completion as Exit)
*
* ```ts import.meta.vitest
* import { Effect, Exit } from "effect"
*
* const success = Effect.succeed(42)
* const failure = Effect.fail("Something went wrong")
*
* const program1 = Effect.exit(success)
* const program2 = Effect.exit(failure)
*
* Effect.runSync(program1) // => Exit.succeed(42)
*
* Effect.runSync(program2) // => Exit.fail("Something went wrong")
* ```
*
* @see {@link catchCause} for fiber interruption versus interruption in a cause
* @see {@link option} for a version that uses `Option` instead.
* @see {@link result} for a version that uses `Result` instead.
*
* @stability stable
* @category error handling
* @since 2.0.0
*/
const exit = exit$1;
/**
* Runs a recovery effect with the full cause of failure.
*
* **When to use**
*
* Use when you need to recover from an `Effect` by inspecting the full `Cause`,
* including recoverable failures, defects, and interruptions, instead of only
* the typed error value.
*
* **Details**
*
* The handler can recover from an interruption in the cause, such as one from
* `Effect.interrupt` or from joining an interrupted fiber.
*
* Interruption of the fiber running `catchCause` is different. In an
* interruptible region, the handler is skipped and the fiber runs its cleanup
* before exiting. A handler in an uninterruptible region can handle an
* interruption delivered in an inner interruptible region. A pending request
* alone neither invokes that handler nor adds an interruption to an unrelated
* failure while the fiber remains uninterruptible.
*
* Defects are unexpected errors that typically shouldn't be recovered from, as
* they often indicate serious issues. However, in some cases, such as
* dynamically loaded plugins, controlled recovery might be needed.
*
* **Example** (Recovering from full failure causes)
*
* ```ts import.meta.vitest
* import { Cause, Effect } from "effect"
* const output: Array<unknown> = []
*
* // An effect that might fail in different ways
* const program = Effect.die("Something went wrong")
*
* // Recover from any cause (including defects)
* const recovered = Effect.catchCause(program, (cause) => {
*   if (Cause.hasDies(cause)) {
*     return Effect.sync(() => { output.push("Caught defect") }).pipe(
*       Effect.as("Recovered from defect")
*     )
*   }
*   return Effect.succeed("Unknown error")
* })
*
* void output.push(Effect.runSync(recovered))
* output // => ["Caught defect", "Recovered from defect"]
* ```
*
* @stability stable
* @category error handling
* @since 4.0.0
*/
const catchCause = catchCause$1;
/**
* Runs an effect synchronously and captures the outcome safely as an `Exit` type, which
* represents the outcome (success or failure) of the effect.
*
* **When to use**
*
* Use to find out whether an effect succeeded or failed,
* including any defects, without dealing with asynchronous operations.
*
* **Details**
*
* The `Exit` type represents the result of the effect. Successful effects are
* wrapped in `Success`, and failed effects are wrapped in `Failure` with a
* `Cause`.
*
* If the effect contains asynchronous operations, `runSyncExit` will
* return an `Failure` with a `Die` cause, indicating that the effect cannot be
* resolved synchronously.
*
* **Example** (Observing synchronous results as Exit)
*
* ```ts import.meta.vitest
* import { Effect, Exit } from "effect"
*
* Effect.runSyncExit(Effect.succeed(1)) // => Exit.succeed(1)
*
* Effect.runSyncExit(Effect.fail("my error")) // => Exit.fail("my error")
* ```
*
* **Example** (Capturing async work as a Die cause)
*
* ```ts import.meta.vitest
* import { Cause, Effect, Exit } from "effect"
*
* const exit = Effect.runSyncExit(Effect.promise(() => Promise.resolve(1)))
* const isAsyncDie = Exit.isFailure(exit) && Exit.hasDies(exit) && exit.cause.reasons.some(
*   (reason) => Cause.isDieReason(reason) && Cause.isAsyncFiberError(reason.defect)
* )
*
* isAsyncDie // => true
* ```
*
* @see {@link runSync} for a version that throws on failure.
*
* @stability stable
* @category running
* @since 2.0.0
*/
const runSyncExit = runSyncExit$1;
/**
* Creates a reusable traced function from an Effect body.
*
* **When to use**
*
* Use when you are defining a reusable Effect function whose implementation
* would otherwise be a normal function returning {@link gen}, and you want
* tracing spans or stack-frame capture.
*
* **Details**
*
* Compared to a plain function that returns {@link gen}, `Effect.fn` reuses the
* generator body instead of allocating a fresh generator closure around the
* arguments on every call. Call `Effect.fn(body, ...)` for a generic
* stack-frame boundary without creating a span. Call
* `Effect.fn("operationName", options?)(body, ...)` when that boundary should
* have a readable operation name and the returned `Effect` should create a
* tracing span when run. {@link SpanOptionsNoTrace} configures span metadata
* such as attributes, links, parent or root selection, kind, sampling, and log
* level. Additional arguments after the generator body act like `pipe`
* transforms: each transform receives the previous result and the original
* function arguments. When those transforms return an `Effect`, the returned
* effect includes stack-frame metadata and, for the named form, a tracing span.
* Generator bodies may declare a `this` parameter; pass `{ self }` before the
* body to bind `this` when the function is created.
*
* **Example** (Defining traced effect functions)
*
* ```ts import.meta.vitest
* import { Effect } from "effect"
*
* const f = Effect.fn("calculateLength")(function*(value: string) {
*   return yield* Effect.succeed(value.length)
* })
*
* //      ┌─── Effect.Effect<number>
* //      ▼
* const program = f("hello")
* Effect.runSync(program) // => 5
* ```
*
* **Example** (Transforming the returned Effect)
*
* ```ts import.meta.vitest
* import { Effect } from "effect"
*
* const f = Effect.fn("formatLength")(
*   function*(value: string) {
*     return yield* Effect.succeed(value.length)
*   },
*   (effect, value) =>
*     effect.pipe(Effect.map((length) => `${value}: ${length}`))
* )
*
* //      ┌─── Effect.Effect<string>
* //      ▼
* const program = f("hello")
* Effect.runSync(program) // => "hello: 5"
* ```
*
* **Example** (Binding this)
*
* ```ts import.meta.vitest
* import { Effect } from "effect"
*
* class Counter {
*   count = 0
*
*   increment = Effect.fn("Counter.increment")(
*     { self: this },
*     function*(this: Counter, by: number) {
*       this.count += by
*       return yield* Effect.succeed(this.count)
*     }
*   )
* }
*
* const counter = new Counter()
*
* //      ┌─── Effect.Effect<number>
* //      ▼
* const program = counter.increment(1)
* Effect.runSync(program) // => 1
* ```
*
* **Example** (Annotating a traced non-parametric function)
*
* ```ts import.meta.vitest
* import { Effect } from "effect"
*
* const f = Effect.fn("calculateLength")(function*(
*   value: string
* ): Effect.fn.Return<number> {
*   return yield* Effect.succeed(value.length)
* })
*
* //      ┌─── Effect.Effect<number>
* //      ▼
* const program = f("hello")
* Effect.runSync(program) // => 5
* ```
*
* **Example** (Annotating a traced parametric function)
*
* ```ts import.meta.vitest
* import { Effect } from "effect"
*
* const f = Effect.fn("succeed")(function*<A>(
*   value: A
* ): Effect.fn.Return<A> {
*   return yield* Effect.succeed(value)
* })
*
* //      ┌─── Effect.Effect<string>
* //      ▼
* const program = f("hello")
* Effect.runSync(program) // => "hello"
* ```
*
* @stability stable
* @category constructors
* @since 3.11.0
*/
const fn = fn$1;
/**
* Applies `map` eagerly when an effect is already resolved.
*
* **When to use**
*
* Use when an already-resolved effect should apply a success transformation
* immediately while pending effects still use regular mapping.
*
* **Details**
*
* Success effects apply the mapping function immediately. Failure effects pass
* through unchanged, and pending effects fall back to regular `map` behavior.
*
* **Example** (Mapping already completed effects)
*
* ```ts import.meta.vitest
* import { Effect } from "effect"
*
* // For resolved effects, the mapping is applied immediately
* const resolved = Effect.succeed(5)
* const mapped = Effect.mapEager(resolved, (n) => n * 2) // Applied eagerly
*
* // For pending effects, behaves like regular map
* const pending = Effect.delay(Effect.succeed(5), 0)
* const mappedPending = Effect.mapEager(pending, (n) => n * 2) // Uses regular map
*
* await Effect.runPromise(Effect.all([mapped, mappedPending])) // => [10, 10]
* ```
*
* @stability stable
* @category mapping
* @since 4.0.0
*/
const mapEager = mapEager$1;
/**
* Applies `mapBoth` eagerly when an effect is already resolved.
*
* **When to use**
*
* Use when an already-resolved effect should transform either success or
* failure immediately while pending effects still use regular channel mapping.
*
* **Details**
*
* Success effects apply `onSuccess` immediately, and failure effects apply
* `onFailure` immediately. Pending effects fall back to regular `mapBoth`
* behavior.
*
* Maps every typed error in the cause, preserving defects, interrupts and
* reason order. Unlike typed recovery, mapping does not convert errors to defects.
*
* **Example** (Mapping both channels eagerly when possible)
*
* ```ts import.meta.vitest
* import { Effect } from "effect"
* const output: Array<unknown> = []
*
* // For resolved effects, the appropriate mapping is applied immediately
* const success = Effect.succeed(5)
* const mapped = Effect.mapBothEager(success, {
*   onFailure: (err: string) => `Failed: ${err}`,
*   onSuccess: (n: number) => n * 2
* }) // onSuccess applied eagerly
*
* const failure = Effect.fail("error")
* const mappedError = Effect.mapBothEager(failure, {
*   onFailure: (err: string) => `Failed: ${err}`,
*   onSuccess: (n: number) => n * 2
* }) // onFailure applied eagerly
*
* void output.push(Effect.runSync(mapped))
* void output.push(Effect.runSync(Effect.flip(mappedError)))
* output // => [10, "Failed: error"]
* ```
*
* @stability stable
* @category mapping
* @since 4.0.0
*/
const mapBothEager = mapBothEager$1;
/**
* Applies `flatMap` eagerly when an effect is already resolved.
*
* **When to use**
*
* Use when an already-resolved successful effect should bind immediately to the
* next effect while pending effects still use regular flat mapping.
*
* **Details**
*
* Success effects apply the flatMap function immediately. Failure effects pass
* through unchanged, and pending effects fall back to regular `flatMap`
* behavior.
*
* **Example** (Flat mapping eagerly when possible)
*
* ```ts import.meta.vitest
* import { Effect } from "effect"
*
* // For resolved effects, the flatMap is applied immediately
* const resolved = Effect.succeed(5)
* const flatMapped = Effect.flatMapEager(resolved, (n) => Effect.succeed(n * 2)) // Applied eagerly
*
* // For pending effects, behaves like regular flatMap
* const pending = Effect.delay(Effect.succeed(5), 0)
* const flatMappedPending = Effect.flatMapEager(
*   pending,
*   (n) => Effect.succeed(n * 2)
* ) // Uses regular flatMap
*
* await Effect.runPromise(Effect.all([flatMapped, flatMappedPending])) // => [10, 10]
* ```
*
* @stability stable
* @category sequencing
* @since 4.0.0
*/
const flatMapEager = flatMapEager$1;
/**
* Creates untraced function effects with eager evaluation optimization.
*
* **Details**
*
* Executes generator functions eagerly when all yielded effects are synchronous,
* stopping at the first async effect and deferring to normal execution.
* Additional arguments after the generator body act like `pipe` transforms, and
* `{ self }` before the body binds `this`, as with {@link fnUntraced}.
*
* **Example** (Defining eager untraced effect functions)
*
* ```ts import.meta.vitest
* import { Effect } from "effect"
*
* const computation = Effect.fnUntracedEager(function*() {
*   yield* Effect.succeed(1)
*   yield* Effect.succeed(2)
*   return "computed eagerly"
* })
*
* const effect = computation() // Executed immediately if all effects are sync
* Effect.runSync(effect) // => "computed eagerly"
* ```
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const fnUntracedEager = fnUntracedEager$1;
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/BigDecimal.js
/**
* Decimal numbers and arithmetic for cases where JavaScript `number` rounding
* is not precise enough. A `BigDecimal` stores digits as a `bigint` plus a
* decimal scale, which lets the module parse, compare, add, subtract, multiply,
* divide, round, and format decimal values such as money, quantities, and
* measurements.
*
* Parsed scales are limited to ±10,000, and operations that align scales throw
* a `RangeError` when the scales differ by more than 20,000.
*
* @stability stable
* @since 2.0.0
*/
const TypeId$11 = "~effect/BigDecimal";
const BigDecimalProto = {
	[TypeId$11]: TypeId$11,
	[symbol$1]() {
		const normalized = normalize(this);
		return combine(string$1(String(normalized.value)), number$1(normalized.scale));
	},
	[symbol](that) {
		return isBigDecimal(that) && compare(this, that) === 0;
	},
	toString() {
		return `BigDecimal(${format(this)})`;
	},
	toJSON() {
		return {
			_id: "BigDecimal",
			value: String(this.value),
			scale: this.scale
		};
	},
	[NodeInspectSymbol]() {
		return this.toJSON();
	},
	pipe() {
		return pipeArguments(this, arguments);
	}
};
/**
* Checks whether a given value is a `BigDecimal`.
*
* **When to use**
*
* Use to validate unknown input and narrow it to `BigDecimal`.
*
* **Example** (Checking BigDecimal values)
*
* ```ts import.meta.vitest
* import { BigDecimal } from "effect"
*
* const decimal = BigDecimal.fromNumber(123.45)
* BigDecimal.isBigDecimal(decimal) // => false
* BigDecimal.isBigDecimal(BigDecimal.fromStringUnsafe("123.45")) // => true
* BigDecimal.isBigDecimal(123.45) // => false
* BigDecimal.isBigDecimal("123.45") // => false
* ```
*
* @stability stable
* @category guards
* @since 2.0.0
*/
const isBigDecimal = (u) => hasProperty(u, TypeId$11);
/**
* Creates a `BigDecimal` from a `bigint` value and a safe integer scale.
*
* **When to use**
*
* Use to construct a decimal directly from its unscaled integer value and
* decimal scale.
*
* **Gotchas**
*
* Throws a `RangeError` if `scale` is not a safe integer.
*
* **Example** (Creating decimals from bigint and scale)
*
* ```ts import.meta.vitest
* import { BigDecimal } from "effect"
*
* // Create 123.45 (12345 with scale 2)
* const decimal = BigDecimal.make(12345n, 2)
* decimal // => BigDecimal.fromStringUnsafe("123.45")
*
* // Create 42 (42 with scale 0)
* const integer = BigDecimal.make(42n, 0)
* integer // => BigDecimal.fromBigInt(42n)
* ```
*
* @see {@link fromBigInt} for constructing an integer decimal from a `bigint`
*
* @stability stable
* @category constructors
* @since 2.0.0
*/
const make$6 = (value, scale) => {
	if (!Number.isSafeInteger(scale)) throw new RangeError(`Scale must be a safe integer, got ${scale}`);
	const o = Object.create(BigDecimalProto);
	o.value = value;
	o.scale = scale;
	return o;
};
const makeNormalized = (value, scale) => {
	const o = make$6(value, scale);
	o.normalized = o;
	return o;
};
const bigint0 = /*#__PURE__*/ BigInt(0);
const bigint1 = /*#__PURE__*/ BigInt(1);
const bigint10 = /*#__PURE__*/ BigInt(10);
const zero = /*#__PURE__*/ makeNormalized(bigint0, 0);
/**
* Normalizes a given `BigDecimal` by removing trailing zeros.
*
* **When to use**
*
* Use to canonicalize decimals that have equivalent values but different
* internal scales.
*
* **Example** (Normalizing trailing zeros)
*
* ```ts import.meta.vitest
* import { BigDecimal } from "effect"
*
* const decimal = BigDecimal.normalize(BigDecimal.fromStringUnsafe("123.00000"))
* const decimalStorage = [decimal.value, decimal.scale] // => [123n, 0]
*
* const largeDecimal = BigDecimal.normalize(BigDecimal.fromStringUnsafe("12300000"))
* const largeDecimalStorage = [largeDecimal.value, largeDecimal.scale] // => [123n, -5]
* ```
*
* @see {@link format} for rendering normalized decimals as strings
*
* @stability stable
* @category scaling
* @since 2.0.0
*/
const normalize = (self) => {
	if (self.normalized === void 0) {
		if (self.value === bigint0) self.normalized = zero;
		else {
			const digits = `${self.value}`;
			const zeros = trailingZeros(digits);
			self.normalized = makeNormalized(BigInt(digits.slice(0, digits.length - zeros)), self.scale - zeros);
		}
	}
	return self.normalized;
};
const trailingZeros = (digits) => {
	let end = digits.length;
	while (digits[end - 1] === "0") end--;
	return digits.length - end;
};
const MAX_COMPARISON_SCALE_ALIGNMENT = 100;
const comparisonPowersOfTen = [bigint1];
const compareBigInt = (self, that) => self === that ? 0 : self < that ? -1 : 1;
const compareMagnitude = (self, that) => {
	const selfDigits = `${self.value < bigint0 ? -self.value : self.value}`;
	const thatDigits = `${that.value < bigint0 ? -that.value : that.value}`;
	const exponentDifference = BigInt(selfDigits.length - thatDigits.length) - BigInt(self.scale) + BigInt(that.scale);
	if (exponentDifference !== bigint0) return exponentDifference < bigint0 ? -1 : 1;
	const length = Math.max(selfDigits.length, thatDigits.length);
	return String$5(selfDigits.padEnd(length, "0"), thatDigits.padEnd(length, "0"));
};
const compare = (self, that) => {
	if (self.scale === that.scale) return compareBigInt(self.value, that.value);
	const selfSign = sign(self);
	const thatSign = sign(that);
	if (selfSign !== thatSign) return selfSign < thatSign ? -1 : 1;
	if (selfSign === 0) return 0;
	const scaleDifference = self.scale - that.scale;
	const absoluteScaleDifference = Math.abs(scaleDifference);
	if (absoluteScaleDifference > MAX_COMPARISON_SCALE_ALIGNMENT) return selfSign === -1 ? compareMagnitude(that, self) : compareMagnitude(self, that);
	const powerOfTen = comparisonPowersOfTen[absoluteScaleDifference] ??= bigint10 ** BigInt(absoluteScaleDifference);
	return scaleDifference > 0 ? compareBigInt(self.value, that.value * powerOfTen) : compareBigInt(self.value * powerOfTen, that.value);
};
/**
* Determines the sign of a given `BigDecimal`.
*
* **When to use**
*
* Use to classify a `BigDecimal` as negative, zero, or positive.
*
* **Example** (Reading decimal signs)
*
* ```ts import.meta.vitest
* import { BigDecimal } from "effect"
*
* BigDecimal.sign(BigDecimal.fromStringUnsafe("-5")) // => -1
* BigDecimal.sign(BigDecimal.fromStringUnsafe("0")) // => 0
* BigDecimal.sign(BigDecimal.fromStringUnsafe("5")) // => 1
* ```
*
* @stability stable
* @category math
* @since 2.0.0
*/
const sign = (n) => n.value === bigint0 ? 0 : n.value < bigint0 ? -1 : 1;
/**
* Formats a `BigDecimal` as a string.
*
* **When to use**
*
* Use to render a `BigDecimal` as plain decimal text when possible.
*
* **Details**
*
* The value is normalized before formatting. Scientific notation is used when
* the absolute value of the normalized scale is at least `16`; otherwise plain
* decimal notation is used.
*
* **Example** (Formatting decimals)
*
* ```ts import.meta.vitest
* import { BigDecimal } from "effect"
*
* BigDecimal.format(BigDecimal.fromStringUnsafe("-5")) // => "-5"
* BigDecimal.format(BigDecimal.fromStringUnsafe("123.456")) // => "123.456"
* BigDecimal.format(BigDecimal.fromStringUnsafe("-0.00000123")) // => "-0.00000123"
* ```
*
* @see {@link toExponential} for always rendering scientific notation
*
* @stability stable
* @category converting
* @since 2.0.0
*/
const format = (n) => {
	const normalized = normalize(n);
	if (Math.abs(normalized.scale) >= 16) return toExponential(normalized);
	const negative = normalized.value < bigint0;
	const absolute = `${negative ? -normalized.value : normalized.value}`;
	const digits = normalized.scale > 0 ? absolute.padStart(normalized.scale + 1, "0") : absolute.padEnd(absolute.length - normalized.scale, "0");
	const point = digits.length - normalized.scale;
	const complete = normalized.scale > 0 ? `${digits.slice(0, point)}.${digits.slice(point)}` : digits;
	return negative ? `-${complete}` : complete;
};
/**
* Formats a given `BigDecimal` as a `string` in scientific notation.
*
* **When to use**
*
* Use to render a `BigDecimal` in scientific notation.
*
* **Example** (Formatting decimals exponentially)
*
* ```ts import.meta.vitest
* import { BigDecimal } from "effect"
*
* BigDecimal.toExponential(BigDecimal.make(123456n, -5)) // => "1.23456e+10"
* ```
*
* @see {@link format} for plain decimal formatting when possible
*
* @stability stable
* @category converting
* @since 3.11.0
*/
const toExponential = (n) => {
	if (isZero(n)) return "0e+0";
	const normalized = normalize(n);
	const digits = `${normalized.value}`;
	const point = normalized.value < bigint0 ? 2 : 1;
	const head = digits.slice(0, point);
	const tail = digits.slice(point);
	const exp = tail.length - normalized.scale;
	return `${head}${tail === "" ? "" : `.${tail}`}e${exp >= 0 ? "+" : ""}${exp}`;
};
/**
* Checks whether a given `BigDecimal` is `0`.
*
* **When to use**
*
* Use to test whether a `BigDecimal` is exactly zero.
*
* **Example** (Checking zero decimals)
*
* ```ts import.meta.vitest
* import { BigDecimal } from "effect"
*
* BigDecimal.isZero(BigDecimal.fromStringUnsafe("0")) // => true
* BigDecimal.isZero(BigDecimal.fromStringUnsafe("1")) // => false
* ```
*
* @stability stable
* @category predicates
* @since 2.0.0
*/
const isZero = (n) => n.value === bigint0;
const typedArrayPrototype = /*#__PURE__*/ Object.getPrototypeOf(Uint8Array.prototype);
(/*#__PURE__*/ Object.getOwnPropertyDescriptor(typedArrayPrototype, "buffer")).get;
(/*#__PURE__*/ Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteOffset")).get;
(/*#__PURE__*/ Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")).get;
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const codes = /*#__PURE__*/ (/* @__PURE__ */ new Uint8Array(123)).fill(255);
for (let i = 0; i < 64; i++) codes[/*#__PURE__*/ alphabet.charCodeAt(i)] = i;
codes[/*#__PURE__*/ "=".charCodeAt(0)] = 0;
({ ...BaseProto });
({ ...BaseProto });
({ ...PipeInspectableProto });
BaseProto.toString, BaseProto[NodeInspectSymbol];
({ ...PipeInspectableProto });
/** @internal */
const SENTINELS_ANNOTATION_KEY = "~sentinels";
/** @internal */
const CONSTRUCTOR_ANNOTATION_KEY = "~constructor";
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/internal/schema/parser.js
/** @internal */
const missing = /*#__PURE__*/ Symbol.for("effect/schema/parser/missing");
/** @internal */
const succeed = succeed$2;
/** @internal */
const missingExit = /*#__PURE__*/ succeed(missing);
/** @internal */
const sameExit = /*#__PURE__*/ Object.assign(/*#__PURE__*/ succeed(missing), { [missing]: true });
/** @internal */
const isSameExit = (result) => result[missing] === true;
/** @internal */
const toOption = (value) => value === missing ? none$1() : some(value);
/** @internal */
const fromOptionExit = (option) => option._tag === "None" ? missingExit : succeed(option.value);
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/SchemaIssue.js
/**
* Describes problems found while decoding, encoding, or checking data with
* schemas.
*
* An `Issue` records what failed and, for nested data, where the failure
* happened. The Schema system uses these values for missing keys, unexpected
* keys, invalid types, invalid values, failed filters, failed transformations,
* and alternatives that did not match. This module also formats issues.
*
* @stability stable
* @since 4.0.0
*/
const TypeId$6 = "~effect/SchemaIssue/Issue";
/**
* Returns `true` if the given value is an {@link Issue}.
*
* **When to use**
*
* Use when you need to narrow an `unknown` value to `Issue` in error-handling
* code, such as distinguishing an `Issue` from other error types in a catch-all
* handler.
*
* **Details**
*
* - Checks for the internal `TypeId` brand on the value.
*
* **Example** (Type-guarding an unknown error)
*
* ```ts import.meta.vitest
* import { SchemaIssue } from "effect"
*
* const issue = new SchemaIssue.MissingKey(undefined)
* SchemaIssue.isIssue(issue) // => true
* SchemaIssue.isIssue("not an issue") // => false
* ```
*
* @see {@link Issue}
*
* @stability stable
* @category guards
* @since 4.0.0
*/
function isIssue(u) {
	return hasProperty(u, TypeId$6) && u[TypeId$6] === TypeId$6;
}
var IssueNodeImpl = class {
	[TypeId$6] = TypeId$6;
	constructor(input, options) {
		if (options?.reportInput === true && input !== missing) this.input = input;
	}
};
/**
* Constructs a schema issue for a failed refinement check.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const Filter$1 = class extends IssueNodeImpl {
	_tag = "Filter";
	/**
	* The filter that failed.
	*/
	filter;
	/**
	* The issue that occurred.
	*/
	issue;
	constructor(filter, issue, input, options) {
		super(input, options);
		this.filter = filter;
		this.issue = issue;
	}
};
/**
* Constructs a schema issue for a failed transformation.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const Encoding = class extends IssueNodeImpl {
	_tag = "Encoding";
	/**
	* The schema that caused the issue.
	*/
	ast;
	/**
	* The issue that occurred.
	*/
	issue;
	constructor(ast, issue, input, options) {
		super(input, options);
		this.ast = ast;
		this.issue = issue;
	}
};
/**
* Constructs a schema issue that points to a nested location.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const Pointer = class extends IssueNodeImpl {
	_tag = "Pointer";
	/**
	* The path to the location in the input that caused the issue.
	*/
	path;
	/**
	* The issue that occurred.
	*/
	issue;
	constructor(path, issue) {
		super();
		this.path = path;
		this.issue = issue;
	}
};
/**
* Constructs a schema issue for a missing key or tuple index.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const MissingKey = class extends IssueNodeImpl {
	_tag = "MissingKey";
	/**
	* The metadata for the issue.
	*/
	annotations;
	constructor(annotations) {
		super();
		this.annotations = annotations;
	}
};
/**
* Constructs a schema issue for an unexpected key or tuple index.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const UnexpectedKey = class extends IssueNodeImpl {
	_tag = "UnexpectedKey";
	/**
	* The schema that caused the issue.
	*/
	ast;
	constructor(ast, input, options) {
		super(input, options);
		this.ast = ast;
	}
};
/**
* Constructs a schema issue that groups multiple child issues.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const Composite = class extends IssueNodeImpl {
	_tag = "Composite";
	/**
	* The schema that caused the issue.
	*/
	ast;
	/**
	* The issues that occurred.
	*/
	issues;
	constructor(ast, issues, input, options) {
		super(input, options);
		this.ast = ast;
		this.issues = issues;
	}
};
/**
* Constructs a schema issue for an input with an invalid runtime type.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const InvalidType = class extends IssueNodeImpl {
	_tag = "InvalidType";
	/**
	* The schema that caused the issue.
	*/
	ast;
	constructor(ast, input, options) {
		super(input, options);
		this.ast = ast;
	}
};
/**
* Constructs a schema issue for a value that violates a constraint.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const InvalidValue = class extends IssueNodeImpl {
	_tag = "InvalidValue";
	/**
	* The metadata for the issue.
	*/
	annotations;
	constructor(annotations, input, options) {
		super(input, options);
		this.annotations = annotations;
	}
};
/** @internal */
function makeCompositeAtKey(compositeAst, pointerKey, pointerIssue, compositeInput, parseOptions) {
	return new Composite(compositeAst, [new Pointer([pointerKey], pointerIssue)], compositeInput, parseOptions);
}
/**
* Constructs a schema issue for a value that matches no union member.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const AnyOf = class extends IssueNodeImpl {
	_tag = "AnyOf";
	/**
	* The schema that caused the issue.
	*/
	ast;
	/**
	* The issues that occurred.
	*/
	issues;
	constructor(ast, issues, input, options) {
		super(input, options);
		this.ast = ast;
		this.issues = issues;
	}
};
/**
* Constructs a schema issue for a value that matches multiple union members.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const OneOf = class extends IssueNodeImpl {
	_tag = "OneOf";
	/**
	* The schema that caused the issue.
	*/
	ast;
	/**
	* The schemas that were successful.
	*/
	successes;
	constructor(ast, successes, input, options) {
		super(input, options);
		this.ast = ast;
		this.successes = successes;
	}
};
function makeFilterIssue(entry, input, options) {
	if (isIssue(entry)) return entry;
	if (typeof entry === "string") return new InvalidValue({ message: entry }, input, options);
	const inner = typeof entry.issue === "string" ? new InvalidValue({ message: entry.issue }, input, options) : entry.issue;
	return new Pointer(entry.path, inner);
}
/** @internal */
function makeSingle(out, input, options) {
	if (out === void 0) return;
	if (typeof out === "boolean") return out ? void 0 : new InvalidValue(void 0, input, options);
	return makeFilterIssue(out, input, options);
}
/** @internal */
function normalizeFilterOutput(ast, out, input, options) {
	if (Array.isArray(out)) {
		if (!isReadonlyArrayNonEmpty(out)) return;
		return out.length === 1 ? makeFilterIssue(out[0], input, options) : new Composite(ast, map$2(out, (entry) => makeFilterIssue(entry, input, options)), input, options);
	}
	return makeSingle(out, input, options);
}
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/internal/schema/cause.js
/** @internal */
function getSchemaIssue(cause) {
	let issue;
	for (const reason of cause.reasons) {
		if (!isFailReason(reason) || !isIssue(reason.error)) return;
		issue ??= reason.error;
	}
	return issue;
}
/** @internal */
function getSchemaIssueOrThrow(cause, message) {
	const issue = getSchemaIssue(cause);
	if (issue === void 0) throw new Error(message, { cause });
	return issue;
}
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/SchemaGetter.js
const makeGetter = (fields) => Object.assign(Object.create(Prototype$1), fields);
const passthrough_$1 = /*#__PURE__*/ makeGetter({ _tag: "Passthrough" });
function passthrough$1() {
	return passthrough_$1;
}
/**
* Creates a getter that applies a pure function to present values.
*
* **When to use**
*
* Use when you need a schema getter for a pure, infallible transformation
* between types.
* - Building encode/decode pairs for `Schema.decodeTo`.
*
* **Details**
*
* - This is the most commonly used constructor.
* - Transforms `Some(e)` to `Some(f(e))` and leaves `None` unchanged.
* - Skips `None` inputs — only called when a value is present.
* - Never fails.
*
* **Example** (Transforming strings to numbers)
*
* ```ts import.meta.vitest
* import { Schema, SchemaGetter } from "effect"
*
* const NumberFromString = Schema.String.pipe(
*   Schema.decodeTo(Schema.Number, {
*     decode: SchemaGetter.transform((s) => Number(s)),
*     encode: SchemaGetter.transform((n) => String(n))
*   })
* )
* Schema.decodeSync(NumberFromString)("42") // => 42
* ```
*
* @see {@link transformEffect} when the transformation returns an `Effect`
* @see {@link transformOptional} when you need to handle `None` inputs
* @see {@link passthrough} when no transformation is needed
*
* @stability stable
* @category transforming
* @since 4.0.0
*/
function transform$1(f) {
	return makeGetter({
		_tag: "Transform",
		transform: f
	});
}
/**
* Coerces any value to a `number` using the global `Number()` constructor.
*
* **When to use**
*
* Use when you need a schema getter to coerce a present encoded value to a
* number with `Number()`.
*
* **Details**
*
* The getter is pure, never fails, and delegates to `globalThis.Number`. It may
* produce `NaN` for non-numeric inputs.
*
* **Example** (Coercing to a number)
*
* ```ts import.meta.vitest
* import { Effect, Option, SchemaGetter } from "effect"
*
* const toNumber = SchemaGetter.Number<string>()
* Effect.runSync(SchemaGetter.run(toNumber, Option.some("42"), {})) // => Option.some(42)
* ```
*
* @see {@link transformEffect} for effectful or validated number parsing
*
* @stability stable
* @category converting
* @since 4.0.0
*/
function Number$3() {
	return transform$1(globalThis.Number);
}
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/SchemaTransformation.js
/**
* Constructs schema middleware from its decode and encode functions.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const Middleware = class extends Class$2 {
	_tag = "Middleware";
	decode;
	encode;
	constructor(decode, encode) {
		super();
		this.decode = decode;
		this.encode = encode;
	}
	flip() {
		return new Middleware(this.encode, this.decode);
	}
};
const TypeId$5 = "~effect/SchemaTransformation/Transformation";
/**
* Constructs a bidirectional schema transformation from its decode and encode getters.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const Transformation = class extends Class$2 {
	[TypeId$5] = TypeId$5;
	_tag = "Transformation";
	decode;
	encode;
	constructor(decode, encode) {
		super();
		this.decode = decode;
		this.encode = encode;
	}
	flip() {
		return new Transformation(this.encode, this.decode);
	}
};
/**
* Returns `true` if `u` is a `Transformation` instance.
*
* **When to use**
*
* Use to check whether a value is already a schema transformation before
* wrapping it.
*
* **Details**
*
* - Pure predicate, no side effects.
* - Acts as a TypeScript type guard.
*
* **Example** (Checking a value)
*
* ```ts import.meta.vitest
* import { SchemaTransformation } from "effect"
*
* SchemaTransformation.isTransformation(SchemaTransformation.trim()) // => true
* SchemaTransformation.isTransformation({ decode: null, encode: null }) // => false
* ```
*
* @see {@link Transformation}
* @see {@link makeTransformation}
*
* @stability stable
* @category guards
* @since 4.0.0
*/
function isTransformation(u) {
	return hasProperty(u, TypeId$5) && u[TypeId$5] === TypeId$5;
}
/**
* Constructs a `Transformation` from an object with `decode` and `encode`
* `Getter`s. If the input is already a `Transformation`, returns it as-is.
*
* **When to use**
*
* Use when you already have schema getter instances and want to pair them into
* a schema transformation.
* - You want idempotent wrapping (won't double-wrap).
*
* **Details**
*
* - Returns the input unchanged if it is already a `Transformation`.
*
* **Example** (Wrapping existing getters)
*
* ```ts import.meta.vitest
* import { SchemaGetter, SchemaTransformation } from "effect"
*
* const t = SchemaTransformation.makeTransformation({
*   decode: SchemaGetter.transform<number, string>((s) => Number(s)),
*   encode: SchemaGetter.transform<string, number>((n) => String(n))
* })
* t._tag // => "Transformation"
* ```
*
* @see {@link transform} — simpler constructor from pure functions
* @see {@link transformEffect} — constructor from effectful functions
* @see {@link Transformation}
*
* @stability stable
* @category constructors
* @since 3.10.0
*/
const makeTransformation = (options) => {
	if (isTransformation(options)) return options;
	return new Transformation(options.decode, options.encode);
};
/**
* Creates a `Transformation` from pure (sync, infallible) decode and encode
* functions.
*
* **When to use**
*
* Use when you need an infallible schema transformation that does not require
* Effect services.
*
* **Details**
*
* - Each function receives the input and returns the output directly.
* - Skips `None` inputs (missing keys) — functions are only called on present values.
* - Does not allocate Effects internally; uses optimized sync path.
*
* **Example** (Converting between cents and dollars)
*
* ```ts import.meta.vitest
* import { Schema, SchemaTransformation } from "effect"
*
* const CentsFromDollars = Schema.Number.pipe(
*   Schema.decodeTo(
*     Schema.Number,
*     SchemaTransformation.transform({
*       decode: (dollars) => dollars * 100,
*       encode: (cents) => cents / 100
*     })
*   )
* )
* Schema.decodeSync(CentsFromDollars)(2.5) // => 250
* ```
*
* @see {@link transformEffect} — for fallible or effectful transformations
* @see {@link transformOptional} — for transformations that handle missing keys
* @see {@link passthrough} — when no conversion is needed
*
* @stability stable
* @category transforming
* @since 3.10.0
*/
function transform(options) {
	return new Transformation(transform$1(options.decode), transform$1(options.encode));
}
const passthrough_ = /*#__PURE__*/ new Transformation(/*#__PURE__*/ passthrough$1(), /*#__PURE__*/ passthrough$1());
function passthrough() {
	return passthrough_;
}
/**
* Decodes a `string` into a `number` and encodes a `number` back to a
* `string`.
*
* **When to use**
*
* Use when you need a schema transformation to parse numeric strings from APIs,
* form data, or URL parameters.
*
* **Details**
*
* Decoding coerces the string to a number like `Number(s)`. Encoding coerces
* the number to a string like `String(n)`, except that negative zero is
* preserved as `"-0"`. This does not validate that the result is finite;
* combine with `Schema.Finite` or `Schema.Int` for stricter checks.
*
* **Example** (Converting a string to a number)
*
* ```ts import.meta.vitest
* import { Schema, SchemaTransformation } from "effect"
*
* const schema = Schema.String.pipe(
*   Schema.decodeTo(Schema.Number, SchemaTransformation.numberFromString)
* )
* Schema.decodeSync(schema)("42") // => 42
* ```
*
* @see {@link bigintFromString}
* @see {@link transform}
*
* @stability stable
* @category converting
* @since 4.0.0
*/
const numberFromString = /*#__PURE__*/ new Transformation(/*#__PURE__*/ Number$3(), /*#__PURE__*/ transform$1((n) => Object.is(n, -0) ? "-0" : globalThis.String(n)));
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/SchemaAST.js
/**
* Represents Effect schemas as runtime trees.
*
* Every `Schema` has an AST made from nodes for declarations, primitives,
* literals, arrays, objects, unions, suspended schemas, checks, annotations,
* encoding links, and parsing context. Most users work with the higher-level
* `Schema` module. Use `SchemaAST` when you need to inspect schema nodes, build
* ASTs programmatically, change encoded or decoded views, collect issues, or
* run low-level schema checks.
*
* @stability stable
* @since 4.0.0
*/
function makeGuard(tag) {
	return (ast) => ast._tag === tag;
}
/**
* Narrows an {@link AST} to {@link Declaration}.
*
* **When to use**
*
* Use to recognize declaration AST nodes before running declaration-specific
* handling.
*
* @see {@link Declaration} for the AST node type narrowed by this guard
*
* @stability stable
* @category guards
* @since 3.10.0
*/
const isDeclaration = /*#__PURE__*/ makeGuard("Declaration");
/**
* Narrows an {@link AST} to {@link Never}.
*
* **When to use**
*
* Use to detect the AST node for a schema that can never match before handling
* other schema variants.
*
* @see {@link Never} for the AST node type narrowed by this guard
* @see {@link never} for the singleton `Never` AST instance
*
* @stability stable
* @category guards
* @since 4.0.0
*/
const isNever = /*#__PURE__*/ makeGuard("Never");
/**
* Narrows an {@link AST} to {@link Literal}.
*
* **When to use**
*
* Use to recognize exact string, number, boolean, or bigint literal AST nodes.
*
* @see {@link Literal} for the AST node type narrowed by this guard
* @see {@link LiteralValue} for the values stored by literal nodes
*
* @stability stable
* @category guards
* @since 3.10.0
*/
const isLiteral = /*#__PURE__*/ makeGuard("Literal");
/**
* Narrows an {@link AST} to {@link UniqueSymbol}.
*
* @stability stable
* @category guards
* @since 3.10.0
*/
const isUniqueSymbol = /*#__PURE__*/ makeGuard("UniqueSymbol");
/**
* Narrows an {@link AST} to {@link Arrays}.
*
* **When to use**
*
* Use to recognize array-like AST nodes before reading their element, rest, or
* mutability metadata.
*
* @see {@link Arrays} for the AST node type narrowed by this guard
*
* @stability stable
* @category guards
* @since 4.0.0
*/
const isArrays = /*#__PURE__*/ makeGuard("Arrays");
/**
* Narrows an {@link AST} to {@link Objects}.
*
* @stability stable
* @category guards
* @since 4.0.0
*/
const isObjects = /*#__PURE__*/ makeGuard("Objects");
/**
* Narrows an {@link AST} to {@link Suspend}.
*
* @stability stable
* @category guards
* @since 3.10.0
*/
const isSuspend = /*#__PURE__*/ makeGuard("Suspend");
/**
* Constructs a {@link Link}.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const Link = class {
	to;
	transformation;
	constructor(to, transformation) {
		this.to = to;
		this.transformation = transformation;
	}
};
/** @internal */
const defaultParseOptions = {};
/**
* Constructs a {@link Context}.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const Context = class {
	isOptional;
	isMutable;
	/** Used for constructor default values (e.g. `withConstructorDefault` API) */
	constructorDefault;
	annotations;
	constructor(isOptional, isMutable, constructorDefault = void 0, annotations = void 0) {
		this.isOptional = isOptional;
		this.isMutable = isMutable;
		this.constructorDefault = constructorDefault;
		this.annotations = annotations;
	}
};
const TypeId$4 = "~effect/Schema";
var ASTNodeImpl = class {
	[TypeId$4] = TypeId$4;
	annotations;
	checks;
	encoding;
	context;
	constructor(annotations = void 0, checks = void 0, encoding = void 0, context = void 0) {
		this.annotations = annotations;
		this.checks = checks;
		this.encoding = encoding;
		this.context = context;
	}
	toString() {
		return `<${this._tag}>`;
	}
};
function flipChecks(ast) {
	return ast.checks === ast.encodingChecks ? ast : copy(ast, {
		checks: ast.encodingChecks,
		encodingChecks: ast.checks,
		encoding: void 0
	});
}
/**
* Constructs a {@link Declaration}.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const Declaration = class extends ASTNodeImpl {
	_tag = "Declaration";
	typeParameters;
	run;
	encodingChecks;
	/**
	* Parser factory {@link flip} swaps in, so a declaration can behave
	* differently when encoding. `undefined` reuses `run`.
	*/
	encodingRun;
	constructor(typeParameters, run, annotations, checks, encoding, context, encodingChecks, encodingRun) {
		super(annotations, checks, encoding, context);
		this.typeParameters = typeParameters;
		this.run = run;
		this.encodingChecks = encodingChecks;
		this.encodingRun = encodingRun;
	}
	/** @internal */
	getParser() {
		let run;
		return (input, options) => {
			if (input === missing) return missingExit;
			run ??= this.run(this.typeParameters);
			try {
				return run(input, this, options);
			} catch (error) {
				return die(error);
			}
		};
	}
	/** @internal */
	recur(recur) {
		const typeParameters = mapOrSame(this.typeParameters, recur);
		return typeParameters === this.typeParameters ? this : copy(this, {
			typeParameters,
			encoding: void 0
		});
	}
	/** @internal */
	flip(recur) {
		const out = flipChecks(this.recur(recur));
		return this.run === this.encodingRun ? out : copy(out, {
			run: this.encodingRun ?? this.run,
			encodingRun: this.run,
			encoding: void 0
		});
	}
	/** @internal */
	getExpected() {
		const expected = this.annotations?.expected;
		if (typeof expected === "string") return expected;
		return "<Declaration>";
	}
};
/**
* Constructs a {@link Unknown}.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const Unknown = class extends ASTNodeImpl {
	_tag = "Unknown";
	/** @internal */
	getParser() {
		return fromRefinement(this, isUnknown);
	}
	/** @internal */
	getExpected() {
		return "unknown";
	}
};
/**
* Provides the singleton {@link Unknown} AST instance.
*
* **When to use**
*
* Use when you need the reusable AST singleton for a schema node that accepts
* every value while keeping parsed values opaque.
*
* @see {@link any} for the singleton that accepts every value as `any`
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const unknown = /*#__PURE__*/ new Unknown();
/**
* Constructs a {@link Literal}.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const Literal$1 = class extends ASTNodeImpl {
	_tag = "Literal";
	literal;
	constructor(literal, annotations, checks, encoding, context) {
		super(annotations, checks, encoding, context);
		if (typeof literal === "number" && !globalThis.Number.isFinite(literal)) throw new Error(`A numeric literal must be finite, got ${format$1(literal)}`);
		this.literal = literal;
	}
	/** @internal */
	getParser() {
		return fromConst(this, this.literal);
	}
	/** @internal */
	matchPart(s, _options) {
		return s === globalThis.String(this.literal) ? this.literal : void 0;
	}
	/** @internal */
	toCodecJson() {
		return typeof this.literal === "bigint" ? literalToString(this) : this;
	}
	/** @internal */
	toCodecStringTree() {
		return typeof this.literal === "string" ? this : literalToString(this);
	}
	/** @internal */
	getExpected() {
		return typeof this.literal === "string" ? JSON.stringify(this.literal) : globalThis.String(this.literal);
	}
};
function literalToString(ast) {
	const literalAsString = globalThis.String(ast.literal);
	return replaceEncoding(ast, [new Link(new Literal$1(literalAsString), new Transformation(transform$1(() => ast.literal), transform$1(() => literalAsString)))]);
}
/**
* Constructs a {@link String}.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const String$2 = class extends ASTNodeImpl {
	_tag = "String";
	/** @internal */
	getParser() {
		return fromRefinement(this, isString$1);
	}
	/** @internal */
	matchPart(s, options) {
		const checks = this.checks;
		return checks && !options.disableChecks && collectIssues(checks, s, void 0, this, options) ? void 0 : s;
	}
	/** @internal */
	getExpected() {
		return "string";
	}
};
/**
* Provides the singleton {@link String} AST instance.
*
* **When to use**
*
* Use as the shared `SchemaAST` node for unconstrained JavaScript strings.
*
* @see {@link String} for the AST node class
* @see {@link isString} for narrowing an AST to a string node
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const string = /*#__PURE__*/ new String$2();
/**
* Constructs a {@link Number}.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const Number$2 = class extends ASTNodeImpl {
	_tag = "Number";
	/** @internal */
	getParser() {
		return fromRefinement(this, isNumber);
	}
	/** @internal */
	matchKey(s, options) {
		return this._match(isStringNumberRegExp, s, options);
	}
	/** @internal */
	matchPart(s, options) {
		return this._match(isStringFiniteRegExp, s, options);
	}
	_match(regexp, s, options) {
		if (!regexp.test(s)) return void 0;
		const value = globalThis.Number(s);
		if (options.disableChecks || !this.checks) return value;
		return collectIssues(this.checks, value, void 0, this, options) ? void 0 : value;
	}
	/** @internal */
	toCodecJson() {
		if (this.checks && (hasCheck(this.checks, "effect/schema/isFinite") || hasCheck(this.checks, "effect/schema/isInt"))) return this;
		return replaceEncoding(this, [numberToJson]);
	}
	/** @internal */
	toCodecStringTree() {
		if (this.toCodecJson() === this) return replaceEncoding(this, [finiteToString]);
		return replaceEncoding(this, [numberToString]);
	}
	/** @internal */
	getExpected() {
		return "number";
	}
};
function hasCheck(checks, id) {
	return checks.some((check) => check.annotations?.representation?.id === id || check._tag === "FilterGroup" && hasCheck(check.checks, id));
}
/**
* Provides the singleton {@link Number} AST instance.
*
* **When to use**
*
* Use when you need the canonical `SchemaAST` node for schemas that accept any
* JavaScript number value.
*
* @see {@link Number} for the AST node class and serialization behavior
* @see {@link Literal} for exact finite numeric literal AST nodes
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const number = /*#__PURE__*/ new Number$2();
/**
* Constructs a {@link Boolean}.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const Boolean$2 = class extends ASTNodeImpl {
	_tag = "Boolean";
	/** @internal */
	getParser() {
		return fromRefinement(this, isBoolean);
	}
	/** @internal */
	getExpected() {
		return "boolean";
	}
};
/**
* Provides the singleton {@link Boolean} AST instance.
*
* **When to use**
*
* Use to reuse the standard AST node that accepts either `true` or `false` when
* constructing schema ASTs directly.
*
* @see {@link Boolean} for the AST node class
* @see {@link Literal} for exact boolean literal AST nodes
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const boolean = /*#__PURE__*/ new Boolean$2();
/**
* Constructs a {@link Arrays}.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const Arrays = class extends ASTNodeImpl {
	_tag = "Arrays";
	isMutable;
	elements;
	rest;
	encodingChecks;
	constructor(isMutable, elements, rest, annotations, checks, encoding, context, encodingChecks) {
		super(annotations, checks, encoding, context);
		this.isMutable = isMutable;
		this.elements = elements;
		this.rest = rest;
		this.encodingChecks = encodingChecks;
		let hasOptional = false;
		for (let i = 0; i < elements.length; i++) if (isOptional(elements[i])) hasOptional = true;
		else if (hasOptional) throw new Error("A required element cannot follow an optional element. ts(1257)");
		if (hasOptional && rest.length > 1) throw new Error("A required element cannot follow an optional element. ts(1257)");
		for (let i = 1; i < rest.length; i++) if (isOptional(rest[i])) throw new Error("An optional element cannot follow a rest element. ts(1266)");
	}
	/** @internal */
	getParser(compile, compileField = compile) {
		const ast = this;
		let elements;
		let rest;
		const elementLen = ast.elements.length;
		const tailLen = Math.max(0, ast.rest.length - 1);
		function getParser(tailThreshold, index) {
			if (index < elementLen) return elements[index];
			else if (index >= tailThreshold) return rest[index - tailThreshold + 1];
			return rest[0];
		}
		const finish = (state) => {
			const { input, len, options } = state;
			if (ast.rest.length === 0 && len > elementLen) for (let i = elementLen; i < len; i++) {
				const unexpected = new UnexpectedKey(ast, input[i], options);
				const issue = new Pointer([i], unexpected);
				if (options.errors === "all") {
					if (state.issues) state.issues.push(issue);
					else state.issues = [issue];
				} else return fail$1(new Composite(ast, [issue], input, options));
			}
			if (state.issues) return fail$1(new Composite(ast, state.issues, input, options));
			return succeed(state.output);
		};
		const parse = (input, options) => {
			const len = input.length;
			const state = {
				ast,
				getParser,
				input,
				len,
				tailThreshold: Math.max(elementLen, len - tailLen),
				output: [],
				issues: void 0,
				options
			};
			const end = ast.rest.length === 0 ? elementLen : Math.max(len, elementLen + tailLen);
			const concurrency = options.concurrency === void 0 ? 1 : resolveConcurrency(options.concurrency);
			const eff = concurrency === 1 ? parseArray(state, input, 0, end) : parseArrayConcurrent(state, input, {
				concurrency,
				end
			});
			if (!eff) return finish(state);
			if (effectIsExit(eff)) return flatMapEager(eff, () => finish(state));
			let first = true;
			return suspend(() => {
				if (!first) return parse(input, options);
				first = false;
				return flatMap(eff, () => finish(state));
			});
		};
		return (input, options) => {
			if (input === missing) return missingExit;
			try {
				if (!Array.isArray(input)) return fail$1(new InvalidType(ast, input, options));
				if (!elements) {
					elements = ast.elements.map((ast) => ({
						ast,
						parser: compileField(ast)
					}));
					rest = ast.rest.map((ast) => ({
						ast,
						parser: compileField(ast)
					}));
				}
				return parse(input, options);
			} catch (error) {
				return die(error);
			}
		};
	}
	/** @internal */
	recur(recur) {
		const elements = mapOrSame(this.elements, recur);
		const rest = mapOrSame(this.rest, recur);
		return elements === this.elements && rest === this.rest ? this : new Arrays(this.isMutable, elements, rest, this.annotations, this.checks, void 0, this.context, this.encodingChecks);
	}
	/** @internal */
	flip(recur) {
		return flipChecks(this.recur(recur));
	}
	/** @internal */
	getExpected() {
		return "array";
	}
};
/** @internal */
function stepArray(s, item, exit, i) {
	if (exit._tag === "Failure") return wrapPropertyKeyIssue(s, s.ast, i, exit);
	const value = isSameExit(exit) ? item : exit[args];
	if (value !== missing) s.output[i] = value;
	else {
		const p = s.getParser(s.tailThreshold, i);
		if (isOptional(p.ast)) return;
		const issue = new Pointer([i], new MissingKey(p.ast.context?.annotations));
		if (s.options.errors === "all") {
			if (s.issues) s.issues.push(issue);
			else s.issues = [issue];
		} else return fail$2(new Composite(s.ast, [issue], s.input, s.options));
	}
}
const parseArrayOptions = {
	onItem(s, item, i) {
		const value = i < s.len ? item : missing;
		return s.getParser(s.tailThreshold, i).parser(value, s.options);
	},
	step: stepArray
};
/** @internal */
const parseArray = /*#__PURE__*/ iterateEager()(parseArrayOptions);
const parseArrayConcurrent = /*#__PURE__*/ iterateConcurrent()(parseArrayOptions);
const wrapPropertyKeyIssue = (s, ast, key, exit) => {
	if (exit.cause.reasons.length === 0) return exit;
	const issue = getSchemaIssue(exit.cause);
	if (issue === void 0) return failCause(map(exit.cause, (issue) => new Composite(ast, [new Pointer([key], issue)], s.input, s.options)));
	const pointer = new Pointer([key], issue);
	if (s.options.errors === "all") {
		if (s.issues) s.issues.push(pointer);
		else s.issues = [pointer];
	} else return fail$2(new Composite(ast, [pointer], s.input, s.options));
};
/**
* floating point or integer, with optional exponent
*
* The mantissa alternation keeps rejection linear: `\d*\.?\d+` retries
* every split of a long digit run.
* @internal
*/
const FINITE_PATTERN = "[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:[Ee][+-]?\\d+)?";
/**
* Returns the object keys that match the index signature parameter schema.
* @internal
*/
function getIndexSignatureKeys(input, parameter, options = defaultParseOptions) {
	let stringKeys;
	let symbolKeys;
	function go(parameter) {
		switch (parameter._tag) {
			case "String":
			case "TemplateLiteral": return (stringKeys ??= Object.keys(input)).filter((k) => parameter.matchPart(k, options) !== void 0);
			case "Number": return (stringKeys ??= Object.keys(input)).filter((k) => parameter.matchKey(k, options) !== void 0);
			case "Symbol": return (symbolKeys ??= Object.getOwnPropertySymbols(input)).filter((k) => Object.prototype.propertyIsEnumerable.call(input, k) && parameter.matchKey(k, options) !== void 0);
			case "Union": return [...new Set(parameter.types.flatMap(go))];
			default: return [];
		}
	}
	return go(parameterFromPropertyKey(toEncoded(parameter)));
}
/**
* Constructs a {@link PropertySignature}.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const PropertySignature = class {
	name;
	type;
	constructor(name, type) {
		this.name = name;
		this.type = type;
	}
};
function isIndexSignatureParameterSide(ast) {
	switch (ast._tag) {
		case "String":
		case "Number":
		case "Symbol":
		case "TemplateLiteral": return true;
		case "Union": return ast.types.every(isIndexSignatureParameterSide);
		default: return false;
	}
}
function isIndexSignatureParameterEncodedSide(ast) {
	const encoded = getLastEncoding(ast);
	switch (encoded._tag) {
		case "String":
		case "Number":
		case "Symbol":
		case "TemplateLiteral": return true;
		case "Union": return encoded.types.every(isIndexSignatureParameterEncodedSide);
		default: return false;
	}
}
function isIndexSignatureParameter(ast) {
	return isIndexSignatureParameterSide(ast) && isIndexSignatureParameterEncodedSide(ast);
}
/**
* Constructs a {@link IndexSignature}.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const IndexSignature = class {
	parameter;
	type;
	constructor(parameter, type) {
		if (!isIndexSignatureParameter(parameter)) throw new Error(`Invalid index signature parameter ${parameter._tag}`);
		this.parameter = parameter;
		this.type = type;
		if (isOptional(type) || type.encoding !== void 0 && isOptional(toEncoded(type))) throw new Error("Cannot use `Schema.optionalKey` or `Schema.optional` with index signatures. Index signatures already allow keys to be absent; use `Schema.UndefinedOr` to allow `undefined` values.");
	}
};
/**
* Constructs a {@link Objects}.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const Objects = class extends ASTNodeImpl {
	_tag = "Objects";
	propertySignatures;
	indexSignatures;
	encodingChecks;
	constructor(propertySignatures, indexSignatures, annotations, checks, encoding, context, encodingChecks) {
		super(annotations, checks, encoding, context);
		this.propertySignatures = propertySignatures;
		this.indexSignatures = indexSignatures;
		this.encodingChecks = encodingChecks;
	}
	/** @internal */
	getParser(compile, compileField = compile) {
		const ast = this;
		const hasProperties = ast.propertySignatures.length;
		const indexCount = ast.indexSignatures.length;
		if (!hasProperties && !indexCount) return fromRefinement(ast, isNotNullish);
		let properties;
		let indexes;
		const compileMembers = () => {
			if (!properties) {
				properties = ast.propertySignatures.map((ps) => ({
					parser: compileField(ps.type),
					name: ps.name,
					type: ps.type,
					ownOnly: requiresOwnProperty(ps.name)
				}));
				indexes = indexCount ? ast.indexSignatures.map((is) => ({
					is,
					parserKey: compile(parameterFromPropertyKey(is.parameter)),
					parserValue: compileField(is.type)
				})) : void 0;
			}
			return properties;
		};
		const makeFallback = () => {
			const expectedKeys = new Set(ast.propertySignatures.map((ps) => typeof ps.name === "number" ? globalThis.String(ps.name) : ps.name));
			const finishIndex = (s, key, k2, inputValue, exitValue) => {
				if (exitValue._tag === "Failure") return wrapPropertyKeyIssue(s, ast, key, exitValue) ?? void_;
				const value = isSameExit(exitValue) ? inputValue : exitValue[args];
				if (k2 !== missing && value !== missing) {
					if (hasProperties && (expectedKeys.has(key) || expectedKeys.has(typeof k2 === "number" ? globalThis.String(k2) : k2))) return void_;
					assignProperty(s.out, k2, value);
				}
				return void_;
			};
			const parseIndex = (s, key, index, exitKey) => {
				if (!exitKey) {
					const eff = index.parserKey(key, s.options);
					if (!effectIsExit(eff)) return flatMap(exit(eff), (exit) => parseIndex(s, key, index, exit));
					exitKey = eff;
				}
				if (exitKey._tag === "Failure") return wrapPropertyKeyIssue(s, ast, key, exitKey) ?? void_;
				const k2 = isSameExit(exitKey) ? key : exitKey[args];
				const inputValue = s.input[key];
				const result = index.parserValue(inputValue, s.options);
				return effectIsExit(result) ? finishIndex(s, key, k2, inputValue, result) : flatMap(exit(result), (exit) => finishIndex(s, key, k2, inputValue, exit));
			};
			const parseStringIndex = (s, key, index) => {
				const inputValue = s.input[key];
				const result = index.parserValue(inputValue, s.options);
				return effectIsExit(result) ? finishIndex(s, key, key, inputValue, result) : flatMap(exit(result), (exit) => finishIndex(s, key, key, inputValue, exit));
			};
			const parseIndexes = indexCount ? iterateConcurrent()({
				onItem: (s, [key, index]) => index.is.parameter === string ? parseStringIndex(s, key, index) : parseIndex(s, key, index),
				step: (_s, _item, exit) => exit._tag === "Failure" ? exit : void 0
			}) : void 0;
			return fnUntracedEager(function* (input, options) {
				if (input === missing) return missing;
				if (!(typeof input === "object" && input !== null && !Array.isArray(input))) return yield* fail$1(new InvalidType(ast, input, options));
				compileMembers();
				const record = input;
				const out = {};
				const state = {
					ast,
					input: record,
					out,
					issues: void 0,
					options
				};
				const errorsAllOption = options.errors === "all";
				const onExcessPropertyError = options.onExcessProperty === "error";
				const concurrency = options.concurrency === void 0 ? 1 : resolveConcurrency(options.concurrency);
				const indexKeys = indexCount && onExcessPropertyError ? ast.indexSignatures.map((index) => getIndexSignatureKeys(record, index.parameter, options)) : void 0;
				if (onExcessPropertyError) {
					const coveredKeys = indexKeys ? new Set(expectedKeys) : expectedKeys;
					if (indexKeys) for (const keys of indexKeys) for (const key of keys) coveredKeys.add(key);
					const inputKeys = ownEnumerableKeys(record);
					for (let i = 0; i < inputKeys.length; i++) {
						const key = inputKeys[i];
						if (!coveredKeys.has(key)) {
							const unexpected = new UnexpectedKey(ast, record[key], options);
							const issue = new Pointer([key], unexpected);
							if (errorsAllOption) {
								if (state.issues) state.issues.push(issue);
								else state.issues = [issue];
								continue;
							} else return yield* fail$1(new Composite(ast, [issue], input, options));
						}
					}
				}
				if (hasProperties) {
					const eff = concurrency === 1 ? parseProperties(state, properties) : parsePropertiesConcurrent(state, properties, { concurrency });
					if (eff) yield* eff;
				}
				if (indexCount && concurrency === 1) for (let i = 0; i < indexCount; i++) {
					const index = indexes[i];
					const parse = index.is.parameter === string ? parseStringIndex : parseIndex;
					const keys = indexKeys?.[i] ?? (index.is.parameter === string ? Object.keys(record) : getIndexSignatureKeys(record, index.is.parameter, options));
					for (let j = 0; j < keys.length; j++) {
						const eff = parse(state, keys[j], index);
						if (!effectIsExit(eff)) yield* eff;
						else if (eff._tag === "Failure") return yield* eff;
					}
				}
				else if (parseIndexes) {
					const keyPairs = empty();
					for (let i = 0; i < indexCount; i++) {
						const index = indexes[i];
						const keys = indexKeys?.[i] ?? (index.is.parameter === string ? Object.keys(record) : getIndexSignatureKeys(record, index.is.parameter, options));
						for (let j = 0; j < keys.length; j++) keyPairs.push([keys[j], index]);
					}
					const eff = parseIndexes(state, keyPairs, { concurrency });
					if (eff) yield* eff;
				}
				if (state.issues) return yield* fail$1(new Composite(ast, state.issues, input, options));
				return out;
			});
		};
		if (indexCount) return makeFallback();
		let fallback;
		const resume = (snapshot, index, pending) => {
			const property = properties[index];
			return flatMap(exit(pending), (exit) => {
				const state = {
					...snapshot,
					out: { ...snapshot.out }
				};
				const terminal = stepProperty(state, property, exit);
				if (terminal) return terminal;
				const done = () => succeed(state.out);
				const eff = parseProperties(state, properties.slice(index + 1));
				return eff ? flatMapEager(eff, done) : done();
			});
		};
		return (input, options) => {
			if (input === missing) return missingExit;
			if (options.errors === "all" || options.onExcessProperty !== void 0 || options.concurrency !== void 0 && resolveConcurrency(options.concurrency) !== 1) return (fallback ??= makeFallback())(input, options);
			if (!(typeof input === "object" && input !== null && !Array.isArray(input))) return fail$1(new InvalidType(ast, input, options));
			const props = compileMembers();
			const record = input;
			const out = {};
			const state = {
				ast,
				input: record,
				out,
				issues: void 0,
				options
			};
			try {
				for (let index = 0; index < props.length; index++) {
					const property = props[index];
					const name = property.name;
					const hasKey = property.ownOnly ? Object.hasOwn(record, name) : name in record;
					const value = hasKey ? record[name] : missing;
					const exit = property.parser(value, options);
					if (!effectIsExit(exit)) return resume(state, index, exit);
					if (isSameExit(exit)) {
						if (hasKey) assignProperty(out, name, value);
						continue;
					}
					const terminal = stepProperty(state, property, exit);
					if (terminal) return terminal;
				}
			} catch (error) {
				return die(error);
			}
			return succeed(out);
		};
	}
	/** @internal */
	recur(recur, recurParameter = recur) {
		const props = mapOrSame(this.propertySignatures, (ps) => {
			const t = recur(ps.type);
			return t === ps.type ? ps : new PropertySignature(ps.name, t);
		});
		const indexes = mapOrSame(this.indexSignatures, (is) => {
			const p = recurParameter(is.parameter);
			const t = recur(is.type);
			return p === is.parameter && t === is.type ? is : new IndexSignature(p, t);
		});
		return props === this.propertySignatures && indexes === this.indexSignatures ? this : copy(this, {
			propertySignatures: props,
			indexSignatures: indexes,
			encoding: void 0
		});
	}
	/** @internal */
	flip(recur) {
		return flipChecks(this.recur(recur));
	}
	/** @internal */
	getExpected() {
		if (this.propertySignatures.length === 0 && this.indexSignatures.length === 0) return "object | array";
		return "object";
	}
};
/** @internal */
function stepProperty(s, p, exit) {
	if (exit._tag === "Failure") return wrapPropertyKeyIssue(s, s.ast, p.name, exit);
	if (isSameExit(exit)) return;
	const value = exit[args];
	if (value !== missing) {
		assignProperty(s.out, p.name, value);
		return;
	}
	delete s.out[p.name];
	if (!isOptional(p.type)) {
		const issue = new Pointer([p.name], new MissingKey(p.type.context?.annotations));
		if (s.options.errors === "all") {
			if (s.issues) s.issues.push(issue);
			else s.issues = [issue];
			return;
		} else return fail$2(new Composite(s.ast, [issue], s.input, s.options));
	}
}
const parsePropertiesOptions = {
	onItem(s, p) {
		if (!(p.ownOnly ? Object.hasOwn(s.input, p.name) : p.name in s.input)) return p.parser(missing, s.options);
		const value = s.input[p.name];
		assignProperty(s.out, p.name, value);
		return p.parser(value, s.options);
	},
	step: stepProperty
};
/** @internal */
const parseProperties = /*#__PURE__*/ iterateEager()(parsePropertiesOptions);
const parsePropertiesConcurrent = /*#__PURE__*/ iterateConcurrent()(parsePropertiesOptions);
function combineChecks(a, b) {
	if (!a) return b;
	if (!b) return a;
	return [...a, ...b];
}
/** @internal */
function struct(fields, checks, annotations) {
	return new Objects(ownEnumerableKeys(fields).map((key) => {
		return new PropertySignature(key, fields[key].ast);
	}), [], annotations, checks);
}
/** @internal */
function getAST(self) {
	return self.ast;
}
/** @internal */
function union(members, options, checks) {
	return new Union$1(members.map(getAST), options, void 0, checks);
}
/** @internal */
const toCandidate = /*#__PURE__*/ memoizeIdempotent((ast) => {
	while (true) {
		if (isSuspend(ast)) return unknown;
		const encoding = ast.encoding;
		if (!encoding) return ast.recur?.(toCandidate, identity) ?? ast;
		if (encoding.some((link) => link.transformation._tag === "Middleware" && link.transformation.decode !== identity)) return unknown;
		ast = encoding[encoding.length - 1].to;
	}
});
function getCandidateTypes(ast) {
	switch (ast._tag) {
		case "Null": return ["null"];
		case "Undefined": return ["undefined"];
		case "String":
		case "TemplateLiteral": return ["string"];
		case "Number": return ["number"];
		case "Boolean": return ["boolean"];
		case "Symbol":
		case "UniqueSymbol": return ["symbol"];
		case "BigInt": return ["bigint"];
		case "Arrays": return ["array"];
		case "ObjectKeyword": return [
			"object",
			"array",
			"function"
		];
		case "Objects": return ast.propertySignatures.length || ast.indexSignatures.length ? ["object"] : [
			"string",
			"number",
			"boolean",
			"symbol",
			"bigint",
			"object",
			"array",
			"function"
		];
		case "Enum": return Array.from(new Set(ast.enums.map(([, v]) => typeof v)));
		case "Literal": return [typeof ast.literal];
		case "Union": return Array.from(new Set(ast.types.flatMap(getCandidateTypes)));
		default: return [
			"null",
			"undefined",
			"string",
			"number",
			"boolean",
			"symbol",
			"bigint",
			"object",
			"array",
			"function"
		];
	}
}
/** @internal */
function collectSentinels(ast) {
	switch (ast._tag) {
		default: return [];
		case "Declaration": {
			const s = ast.annotations?.[SENTINELS_ANNOTATION_KEY];
			return Array.isArray(s) ? s : [];
		}
		case "Objects": return ast.propertySignatures.flatMap((ps) => {
			const type = ps.type;
			if (!isOptional(type)) {
				if (isLiteral(type)) return [{
					key: ps.name,
					literal: type.literal
				}];
				if (isUniqueSymbol(type)) return [{
					key: ps.name,
					literal: type.symbol
				}];
			}
			return [];
		});
		case "Arrays": return ast.elements.flatMap((e, i) => {
			if (!isOptional(e)) {
				if (isLiteral(e)) return [{
					key: i,
					literal: e.literal
				}];
				if (isUniqueSymbol(e)) return [{
					key: i,
					literal: e.symbol
				}];
			}
			return [];
		});
		case "Union": {
			if (ast.types.length === 0) return [];
			const members = ast.types.map((type) => collectSentinels(toCandidate(type)));
			return members[0].filter((s) => members.every((sentinels) => sentinels.some((o) => o.key === s.key && o.literal === s.literal)));
		}
		case "Suspend": return collectSentinels(ast.thunk());
	}
}
const candidateIndexCache = /*#__PURE__*/ new WeakMap();
const emptyCandidates = /*#__PURE__*/ Object.freeze([]);
const getRuntimeType = (input) => input === null ? "null" : Array.isArray(input) ? "array" : typeof input;
const objectPrototypeKeys = /*#__PURE__*/ new Set(Reflect.ownKeys(Object.prototype)).add("__proto__");
/**
* Fields named after `Object.prototype` members must be own properties.
*
* @internal
*/
const requiresOwnProperty = (key) => objectPrototypeKeys.has(typeof key === "number" ? globalThis.String(key) : key);
const hasPropertySignature = (input, key) => Object.hasOwn(input, key) || key in input && !requiresOwnProperty(key);
/** @internal */
function getCandidateIndex(types) {
	let index = candidateIndexCache.get(types);
	if (index) return index;
	let bySentinel;
	let sentinelCandidateCount = 0;
	let otherwise;
	let literalCandidates;
	let onlyLiterals = true;
	const literalOf = [];
	for (let i = 0; i < types.length; i++) {
		const a = types[i];
		const encoded = toCandidate(a);
		if (isNever(encoded)) continue;
		if (isLiteral(encoded) || isUniqueSymbol(encoded)) {
			literalCandidates ??= /* @__PURE__ */ new Map();
			const literal = isLiteral(encoded) ? encoded.literal : encoded.symbol;
			literalOf[i] = literal;
			let arr = literalCandidates.get(literal);
			if (!arr) literalCandidates.set(literal, arr = []);
			arr.push(i);
		} else onlyLiterals = false;
		const sentinels = collectSentinels(encoded);
		if (sentinels.length) {
			bySentinel ??= /* @__PURE__ */ new Map();
			sentinelCandidateCount++;
			for (const { key, literal } of sentinels) {
				let entry = bySentinel.get(key);
				if (!entry) bySentinel.set(key, entry = [/* @__PURE__ */ new Map(), /* @__PURE__ */ new Set()]);
				entry[1].add(i);
				let indexes = entry[0].get(literal);
				if (!indexes) entry[0].set(literal, indexes = /* @__PURE__ */ new Set());
				indexes.add(i);
			}
		} else {
			otherwise ??= {};
			const candidateTypes = getCandidateTypes(encoded);
			for (const t of candidateTypes) (otherwise[t] ??= []).push(i);
		}
	}
	const fallbacks = {};
	const getFallback = (type) => fallbacks[type] ??= Object.freeze(otherwise?.[type] ?? emptyCandidates);
	if (onlyLiterals && literalCandidates) {
		literalCandidates.forEach(Object.freeze);
		index = (input) => literalCandidates.get(input) ?? emptyCandidates;
	} else if (bySentinel?.size === 1 && !otherwise) {
		const [key, [byValue]] = bySentinel.entries().next().value;
		const candidates = /* @__PURE__ */ new Map();
		for (const [literal, indexes] of byValue) candidates.set(literal, Object.freeze(Array.from(indexes)));
		const all = Object.freeze(types.map((_, i) => i));
		index = (input, isConstructor) => {
			if (isObjectKeyword(input)) {
				const value = hasPropertySignature(input, key) ? input[key] : void 0;
				if (value !== void 0) return candidates.get(value) ?? emptyCandidates;
				if (isConstructor) return all;
			}
			return emptyCandidates;
		};
	} else if (bySentinel) {
		let commonSentinel;
		for (const entry of bySentinel) if ((!commonSentinel || entry[1][0].size > commonSentinel[1][0].size) && entry[1][1].size === sentinelCandidateCount) commonSentinel = entry;
		index = (input, isConstructor) => {
			const runtimeType = getRuntimeType(input);
			if (!isObjectKeyword(input)) return getFallback(runtimeType);
			const selected = new Set(otherwise?.[runtimeType]);
			let directKey;
			if (commonSentinel) {
				const [key, [byValue]] = commonSentinel;
				const hasKey = hasPropertySignature(input, key);
				const value = hasKey ? input[key] : void 0;
				if (hasKey && (!isConstructor || value !== void 0)) {
					const match = byValue.get(value);
					if (!match) return getFallback(runtimeType);
					for (const i of match) selected.add(i);
					directKey = key;
				}
			}
			if (directKey === void 0) for (const [key, [byValue, all]] of bySentinel) {
				const hasKey = hasPropertySignature(input, key);
				const value = hasKey ? input[key] : void 0;
				if (hasKey && (!isConstructor || value !== void 0)) {
					const match = byValue.get(value);
					if (match) for (const i of match) selected.add(i);
				} else if (isConstructor) for (const i of all) selected.add(i);
			}
			for (const [key, [byValue, all]] of bySentinel) {
				if (key === directKey) continue;
				const hasKey = hasPropertySignature(input, key);
				const value = hasKey ? input[key] : void 0;
				if (hasKey && (!isConstructor || value !== void 0)) {
					const match = byValue.get(value);
					for (const i of selected) if (all.has(i) && !match?.has(i)) selected.delete(i);
				}
			}
			return Array.from(selected).sort((a, b) => a - b);
		};
	} else index = (input) => {
		const fallback = getFallback(getRuntimeType(input));
		return literalCandidates ? fallback.filter((i) => literalOf[i] === void 0 || literalOf[i] === input) : fallback;
	};
	candidateIndexCache.set(types, index);
	return index;
}
/**
* Constructs a {@link Union}.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const Union$1 = class extends ASTNodeImpl {
	_tag = "Union";
	types;
	options;
	encodingChecks;
	constructor(types, options, annotations, checks, encoding, context, encodingChecks) {
		super(annotations, checks, encoding, context);
		this.types = types;
		this.options = options;
		this.encodingChecks = encodingChecks;
	}
	/** @internal */
	getParser(compile, compileField) {
		const ast = this;
		const isConstructor = compileField !== void 0;
		const parsers = [];
		const parser = (i) => parsers[i] ??= compile(ast.types[i]);
		let index;
		return (input, options) => {
			if (input === missing) return missingExit;
			const candidates = (index ??= getCandidateIndex(ast.types))(input, isConstructor);
			if (candidates.length === 0) return fail$1(new AnyOf(ast, [], input, options));
			if (candidates.length === 1) {
				const result = parser(candidates[0])(input, options);
				if (result._tag === "Success") return result;
				return effectIsExit(result) ? failSingleUnionCandidate(ast, result.cause, input, options) : catchSingleUnionCandidate(ast, result, input, options);
			}
			return parseUnionCandidates(ast, parser, candidates, input, options);
		};
	}
	/** @internal */
	recur(recur) {
		const types = mapOrSame(this.types, recur);
		return types === this.types ? this : copy(this, {
			types,
			encoding: void 0
		});
	}
	/** @internal */
	flip(recur) {
		return flipChecks(this.recur(recur));
	}
	/** @internal */
	matchPart(s, options) {
		for (const type of this.types) {
			const out = type.matchPart(s, options);
			if (out !== void 0) return out;
		}
	}
	/** @internal */
	getExpected(getExpected) {
		const expected = this.annotations?.expected;
		if (typeof expected === "string") return expected;
		if (this.types.length === 0) return "never";
		const types = this.types.map((type) => {
			const encoded = toEncoded(type);
			switch (encoded._tag) {
				case "Arrays": {
					const literals = encoded.elements.filter(isLiteral);
					if (literals.length > 0) return `${formatIsMutable(encoded.isMutable)}[ ${literals.map((e) => getExpected(e) + formatIsOptional(e.context?.isOptional)).join(", ")}, ... ]`;
					break;
				}
				case "Objects": {
					const literals = encoded.propertySignatures.filter((ps) => isLiteral(ps.type));
					if (literals.length > 0) return `{ ${literals.map((ps) => `${formatIsMutable(ps.type.context?.isMutable)}${formatPropertyKey(ps.name)}${formatIsOptional(ps.type.context?.isOptional)}: ${getExpected(ps.type)}`).join(", ")}, ... }`;
					break;
				}
			}
			return getExpected(encoded);
		});
		return Array.from(new Set(types)).join(" | ");
	}
};
function failSingleUnionCandidate(ast, cause, input, options) {
	const issue = getSchemaIssue(cause);
	if (!issue) return failCause(cause);
	return fail$2(new AnyOf(ast, [issue], input, options));
}
function catchSingleUnionCandidate(ast, result, input, options) {
	return catchCause(result, (cause) => failSingleUnionCandidate(ast, cause, input, options));
}
function parseUnionCandidates(ast, parser, candidates, input, options) {
	const state = {
		ast,
		parser,
		input,
		out: void 0,
		successes: ast.options?.mode === "oneOf" ? [] : void 0,
		issues: void 0,
		options
	};
	const eff = parseUnion(state, candidates);
	if (!eff) {
		if (state.out) return state.out;
		return fail$1(new AnyOf(ast, state.issues ?? [], input, options));
	}
	if (effectIsExit(eff)) return resumeUnion(eff, state);
	let first = true;
	return suspend(() => {
		if (!first) return parseUnionCandidates(ast, parser, candidates, input, options);
		first = false;
		return resumeUnion(eff, state);
	});
}
function resumeUnion(eff, state) {
	return flatMapEager(eff, (_) => {
		if (state.out) return isSameExit(state.out) ? succeed$1(state.input) : state.out;
		return fail$1(new AnyOf(state.ast, state.issues ?? [], state.input, state.options));
	});
}
const parseUnion = /*#__PURE__*/ iterateEager()({
	onItem(s, i) {
		return s.parser(i)(s.input, s.options);
	},
	step(s, i, exit) {
		if (exit._tag === "Failure") {
			const issue = getSchemaIssue(exit.cause);
			if (issue === void 0) return exit;
			if (s.issues) s.issues.push(issue);
			else s.issues = [issue];
		} else {
			if (s.out && s.successes) {
				s.successes.push(s.ast.types[i]);
				return fail$2(new OneOf(s.ast, s.successes, s.input, s.options));
			}
			s.out = exit;
			if (s.successes) s.successes.push(s.ast.types[i]);
			else return void_;
		}
	}
});
const nonFiniteLiterals = /*#__PURE__*/ new Union$1([
	/*#__PURE__*/ new Literal$1("Infinity"),
	/*#__PURE__*/ new Literal$1("-Infinity"),
	/*#__PURE__*/ new Literal$1("NaN")
]);
function formatIsMutable(isMutable) {
	return isMutable ? "" : "readonly ";
}
function formatIsOptional(isOptional) {
	return isOptional ? "?" : "";
}
function memoizeThunk(thunk) {
	let ast;
	return () => ast ??= thunk();
}
/**
* Constructs a {@link Filter}.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const Filter = class extends Class$2 {
	_tag = "Filter";
	run;
	annotations;
	/**
	* Whether the parsing process should be aborted after this check has failed.
	*/
	aborted;
	constructor(run, annotations = void 0, aborted = false) {
		super();
		this.run = run;
		this.annotations = annotations;
		this.aborted = aborted;
	}
	annotate(annotations) {
		return new Filter(this.run, {
			...this.annotations,
			...annotations
		}, this.aborted);
	}
	abort() {
		return new Filter(this.run, this.annotations, true);
	}
	and(other, annotations) {
		return new FilterGroup([this, other], annotations);
	}
};
/**
* Constructs a {@link FilterGroup}.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
const FilterGroup = class extends Class$2 {
	_tag = "FilterGroup";
	checks;
	annotations;
	constructor(checks, annotations = void 0) {
		super();
		this.checks = checks;
		this.annotations = annotations;
	}
	annotate(annotations) {
		return new FilterGroup(this.checks, {
			...this.annotations,
			...annotations
		});
	}
	and(other, annotations) {
		return new FilterGroup([this, other], annotations);
	}
};
/** @internal */
function makeFilter$1(filter, annotations, aborted = false) {
	return new Filter((input, ast, options) => normalizeFilterOutput(ast, filter(input, ast, options), input, options), annotations, aborted);
}
/** @internal */
function isFinite(annotations) {
	return makeFilter$1((n) => globalThis.Number.isFinite(n), {
		expected: "a finite number",
		representation: {
			id: "effect/schema/isFinite",
			payload: null
		},
		toJsonSchema: () => ({ type: "number" }),
		arbitraryConstraint: { number: "finite" },
		...annotations
	});
}
const numberToJson = /*#__PURE__*/ new Link(/*#__PURE__*/ new Union$1([/* @__PURE__ */ appendChecks(number, [/*#__PURE__*/ isFinite()]), nonFiniteLiterals]), /*#__PURE__*/ new Transformation(/*#__PURE__*/ Number$3(), /*#__PURE__*/ transform$1((n) => globalThis.Number.isFinite(n) ? n : globalThis.String(n))));
/**
* Creates a {@link Filter} that validates strings by running `RegExp.test`.
*
* **When to use**
*
* Use when string validation should be represented as a schema `Filter` backed
* by a regular expression.
*
* **Details**
*
* The filter can be used with `Schema.check` or attached directly to a
* `String` AST node through checks. The regular expression is cloned and its
* `lastIndex` is reset before each test, so global and sticky expressions are
* deterministic and the provided regular expression is not mutated. The
* regular expression source is stored in annotations for serialization and
* arbitrary generation.
*
* **Gotchas**
*
* Arbitrary metadata preserves both `regExp.source` and `regExp.flags`.
* Implementations that cannot consume all flags may still use the source as a
* generation hint because the Schema filter validates every generated value.
* JSON Schema has no way to carry JavaScript regular-expression flags. Unless
* annotations provide `toJsonSchema`, the RegExp constraint is omitted from
* JSON Schema export.
*
* **Example** (Validating an email pattern)
*
* ```ts import.meta.vitest
* import { SchemaAST } from "effect"
*
* const emailFilter = SchemaAST.isPattern(/^[^@]+@[^@]+$/)
* emailFilter.run("alice@example.com", SchemaAST.string, {}) // => undefined
* emailFilter.run("invalid", SchemaAST.string, {})?._tag // => "InvalidValue"
* ```
*
* @see {@link Filter}
* @stability stable
* @category constructors
* @since 4.0.0
*/
function isPattern(regExp, annotations) {
	const copy = new globalThis.RegExp(regExp);
	const payload = {
		source: copy.source,
		flags: copy.flags
	};
	return makeFilter$1((s) => {
		copy.lastIndex = 0;
		return copy.test(s);
	}, {
		expected: `a string matching the RegExp ${payload.source}`,
		representation: {
			id: "effect/schema/isPattern",
			payload
		},
		toJsonSchema: () => [{}, true],
		arbitraryConstraint: { patterns: [payload] },
		...annotations
	});
}
const bodyOwners = /*#__PURE__*/ new WeakMap();
function copy(ast, changes) {
	return Object.assign(Object.create(Object.getPrototypeOf(ast)), ast, changes);
}
function copyBody(ast, changes) {
	const out = copy(ast, changes);
	bodyOwners.set(out, getContextOwner(ast));
	return out;
}
/** @internal */
function getContextOwner(ast) {
	const existing = bodyOwners.get(ast);
	if (existing !== void 0) return existing;
	if (ast.encoding === void 0) return ast;
	const owner = copy(ast, { encoding: void 0 });
	bodyOwners.set(ast, owner);
	return owner;
}
/** @internal */
function replaceEncoding(ast, encoding) {
	return ast.encoding === encoding ? ast : copyBody(ast, { encoding });
}
/** @internal */
function replaceContext(ast, context) {
	if (ast.context === context) return ast;
	const owner = getContextOwner(ast);
	if (owner.context === context && owner.encoding === ast.encoding) return owner;
	return copyBody(ast, { context });
}
/** @internal */
function getLastEncoding(ast) {
	return ast.encoding ? getLastEncoding(ast.encoding[ast.encoding.length - 1].to) : ast;
}
/** @internal */
function annotate(ast, annotations) {
	if (ast.checks) return replaceChecks(ast, mapLast(ast.checks, (check) => check.annotate(annotations)));
	return copy(ast, { annotations: {
		...ast.annotations,
		...annotations
	} });
}
/** @internal */
function replaceChecks(ast, checks) {
	if (ast._tag === "Suspend" && checks) throw new Error("Cannot add checks to Suspend");
	if (ast.checks === checks) return ast;
	return copy(ast, { checks });
}
/** @internal */
function appendChecks(ast, checks) {
	return replaceChecks(ast, combineChecks(ast.checks, checks));
}
/** @internal */
function mapLink(link, f) {
	const to = f(link.to);
	return to === link.to ? link : new Link(to, link.transformation);
}
function mapLast(items, f) {
	const last = items[items.length - 1];
	const out = f(last);
	if (last === out) return items;
	const copy = [...items];
	copy[copy.length - 1] = out;
	return copy;
}
function updateLastLink(encoding, f) {
	return mapLast(encoding, (link) => mapLink(link, f));
}
/** @internal */
function applyToSelfOrLastLinkEncodingIdempotent(f, options) {
	function out(ast) {
		if (ast.encoding) {
			const last = ast.encoding[ast.encoding.length - 1];
			return options?.stopAt?.(last) ? ast : replaceEncoding(ast, updateLastLink(ast.encoding, out));
		}
		return f(ast);
	}
	return memoizeIdempotent(out);
}
function appendTransformation(from, transformation, to) {
	const link = new Link(from, transformation);
	return replaceEncoding(to, to.encoding ? [...to.encoding, link] : [link]);
}
function mapOrSame(as, f) {
	let out;
	for (let i = 0; i < as.length; i++) {
		const a = as[i];
		const fa = f(a);
		if (out) out[i] = fa;
		else if (fa !== a) {
			out = new Array(as.length);
			for (let j = 0; j < i; j++) out[j] = as[j];
			out[i] = fa;
		}
	}
	return out ?? as;
}
function updateContext(ast, optional = isOptional(ast), mutable = isMutable(ast), constructorDefault = ast.context?.constructorDefault, annotations = ast.context?.annotations) {
	return replaceContext(ast, new Context(optional, mutable, constructorDefault, annotations));
}
/** @internal */
function annotateKey(ast, annotations) {
	return updateContext(ast, void 0, void 0, void 0, ast.context ? {
		...ast.context.annotations,
		...annotations
	} : annotations);
}
/** @internal */
function withConstructorDefault$1(ast, defaultValue) {
	return updateContext(ast, void 0, void 0, defaultValue);
}
/**
* Attaches a `Transformation` to the `to` AST, making it decode from the
* `from` AST and encode back to it.
*
* **Details**
*
* This is the low-level primitive behind `Schema.decodeTo`. It appends a
* {@link Link} to the `to` node's encoding chain.
*
* - Returns a new AST with the same type as `to`.
*
* @see {@link Link}
* @see {@link Encoding}
* @see {@link flip}
* @stability stable
* @category transforming
* @since 4.0.0
*/
function decodeTo$1(from, to, transformation) {
	return appendTransformation(from, transformation, to);
}
/**
* Returns `true` if the AST node represents an optional property.
*
* **Details**
*
* Checks `ast.context?.isOptional`. Defaults to `false` when no
* {@link Context} is set.
*
* @see `Schema.optionalKey`
* @see {@link Context}
* @stability stable
* @category predicates
* @since 4.0.0
*/
function isOptional(ast) {
	return ast.context?.isOptional ?? false;
}
/** @internal */
function isMutable(ast) {
	return ast.context?.isMutable ?? false;
}
function isStructuralCheck(check) {
	return check.annotations?.["~structural"] === true || check._tag === "FilterGroup" && check.checks.every(isStructuralCheck);
}
function extractStructuralChecks(checks) {
	function extract(check) {
		if (isStructuralCheck(check)) return [check];
		return check._tag === "FilterGroup" ? check.checks.flatMap(extract) : [];
	}
	const out = checks.flatMap(extract);
	return isArrayNonEmpty(out) ? out : void 0;
}
function everyNode(root, predicate, proven) {
	const nodes = /* @__PURE__ */ new Set([root]);
	for (const ast of nodes) {
		if (proven?.has(ast)) continue;
		if (!predicate(ast)) return false;
		if (!isSuspend(ast) && "recur" in ast) ast.recur(visit);
	}
	if (proven) for (const ast of nodes) proven.add(ast);
	return true;
	function visit(child) {
		nodes.add(child);
		return child;
	}
}
const preservesShape = /*#__PURE__*/ new WeakSet();
function projectChecks(ast, checks) {
	const structural = isArrays(ast) || isObjects(ast) || isDeclaration(ast) && ast.typeParameters.length > 0;
	if (structural && checks.every(isStructuralCheck) || everyNode(ast, (node) => !node.encoding && !isSuspend(node), preservesShape)) return checks;
	if (structural) return extractStructuralChecks(checks);
}
function hasDirectionalParser(ast) {
	return isDeclaration(ast) && ast.encodingRun !== void 0 && ast.encodingRun !== ast.run;
}
function canReuse(root, edge) {
	function same(ast) {
		if (isSuspend(ast)) return ast.thunk === edge;
		return !hasDirectionalParser(ast) && !("encodingChecks" in ast && ast.checks && projectChecks(ast, ast.checks) !== ast.checks);
	}
	return everyNode(root, same);
}
const types = /*#__PURE__*/ new WeakMap();
const reversed = /*#__PURE__*/ new WeakMap();
const encoded = /*#__PURE__*/ new WeakSet();
const reprojected = /*#__PURE__*/ new WeakSet();
const flippedFrom = /*#__PURE__*/ new WeakMap();
const flippedThunks = /*#__PURE__*/ new WeakMap();
/**
* Strips all encoding transformations from an AST, returning the decoded
* (type-level) representation.
*
* **Details**
*
* - Memoized: same input reference → same output reference.
* - Recursively walks into composite nodes ({@link Arrays}, {@link Objects},
*   {@link Union}, {@link Suspend}).
*
* **Example** (Getting the type AST)
*
* ```ts import.meta.vitest
* import { Schema, SchemaAST } from "effect"
*
* const schema = Schema.NumberFromString
* const typeAst = SchemaAST.toType(schema.ast)
* typeAst._tag // => "Number"
* ```
*
* @see {@link toEncoded}
* @see {@link flip}
* @stability stable
* @category transforming
* @since 4.0.0
*/
const toType = (ast) => flippedFrom.has(ast) ? toFlippedType(ast) : stripEncoding(ast);
const toFlippedType = /*#__PURE__*/ memoize((ast) => {
	const source = flippedFrom.get(ast);
	if (source && encoded.has(source)) return source;
	const out = stripEncoding(ast);
	if (source) encoded.add(out);
	return out;
});
function stripEncoding(ast) {
	const cached = types.get(ast);
	if (cached) return cached;
	const source = flippedFrom.get(ast);
	const wasProjected = source && types.get(source) === source;
	const out = source && reversed.get(source) || projectType(ast);
	if (wasProjected) reversed.set(source, out);
	types.set(ast, out);
	if (out !== ast) types.set(out, out);
	return out;
}
function projectOwner(ast, project) {
	const owner = getContextOwner(ast);
	if (owner !== ast) {
		const out = project(owner);
		return out === owner && !ast.encoding ? ast : replaceContext(out, ast.context);
	}
}
function projectType(ast) {
	const owned = projectOwner(ast, stripEncoding);
	if (owned) return owned;
	if (isSuspend(ast)) return flippedThunks.get(ast.thunk)?.project(ast) ?? ast.recur(stripEncoding);
	const type = "recur" in ast ? ast.recur(stripEncoding) : ast;
	if ("encodingChecks" in type && type.encodingChecks) return copy(type, {
		encodingChecks: void 0,
		checks: combineChecks(projectChecks(ast, type.encodingChecks), type.checks)
	});
	return type === ast && hasDirectionalParser(type) && flippedFrom.has(ast) ? copy(type, {}) : type;
}
/**
* Returns the encoded (wire-format) AST by flipping and then stripping
* encodings.
*
* **Details**
*
* Equivalent to `toType(flip(ast))`. This gives you the AST that describes
* the shape of the serialized/encoded data.
*
* - Memoized: same input reference → same output reference.
*
* **Example** (Getting the encoded AST)
*
* ```ts import.meta.vitest
* import { Schema, SchemaAST } from "effect"
*
* const schema = Schema.NumberFromString
* const encodedAst = SchemaAST.toEncoded(schema.ast)
* encodedAst._tag // => "String"
* ```
*
* @see {@link toType}
* @see {@link flip}
* @stability stable
* @category transforming
* @since 4.0.0
*/
const toEncoded = (ast) => toType(flip(ast));
function flipEncoding(ast, encoding) {
	let from = replaceEncoding(ast, void 0);
	const reversed = encoding.map((link) => {
		const out = new Link(flip(from), link.transformation.flip());
		from = link.to;
		return out;
	}).reverse();
	const to = flip(from);
	return replaceEncoding(to, to.encoding ? [...to.encoding, ...reversed] : reversed);
}
/**
* Swaps the decode and encode directions of an AST's {@link Encoding} chain.
*
* **Details**
*
* After flipping, what was decoding becomes encoding and vice versa. This is
* the core operation behind `Schema.encodeEffect` — encoding a value is decoding
* with a flipped SchemaAST.
*
* - Memoized: same input reference → same output reference.
* - Recursively walks composite nodes.
*
* @see {@link toType}
* @see {@link toEncoded}
* @stability stable
* @category transforming
* @since 4.0.0
*/
const flip = /*#__PURE__*/ memoize((ast) => {
	const out = flipAST(ast);
	if (out !== ast) flippedFrom.set(out, ast);
	return out;
});
function flipAST(ast) {
	if (ast.encoding) return flipEncoding(ast, ast.encoding);
	const owned = projectOwner(ast, flip);
	if (owned) return owned;
	if (isSuspend(ast)) {
		const previous = flippedThunks.get(ast.thunk);
		if (previous) return copy(ast, { thunk: previous.source.thunk });
		const flipped = ast.recur(flip);
		flippedThunks.set(flipped.thunk, {
			source: ast,
			project(node) {
				const thunk = memoizeThunk(() => reverseBody(ast.thunk(), thunk));
				return copy(node, { thunk });
			}
		});
		return flipped;
	}
	return "flip" in ast ? ast.flip(flip) : ast;
}
function reverseBody(body, edge) {
	if (types.get(body) !== body) return stripEncoding(flip(body));
	const existing = reversed.get(body);
	if (existing) return existing;
	if (canReuse(body, edge)) {
		reversed.set(body, body);
		return body;
	}
	const out = stripEncoding(flip(body));
	if (reprojected.has(body) && !reversed.has(out)) reversed.set(out, body);
	reprojected.add(out);
	return out;
}
function fromConst(ast, value) {
	const succeed$6 = value === 0 ? sameExit : succeed(value);
	return (input, options) => {
		if (input === missing) return missingExit;
		if (input === value) return succeed$6;
		return fail$1(new InvalidType(ast, input, options));
	};
}
function fromRefinement(ast, refinement) {
	return (input, options) => {
		if (input === missing) return missingExit;
		if (refinement(input)) return sameExit;
		return fail$1(new InvalidType(ast, input, options));
	};
}
/** @internal */
const parameterFromPropertyKey = /*#__PURE__*/ applyToSelfOrLastLinkEncodingIdempotent((ast) => {
	switch (ast._tag) {
		default: return ast;
		case "Number": return ast.toCodecStringTree();
		case "Union": return ast.recur(parameterFromPropertyKey);
	}
});
const isStringFiniteRegExp = /*#__PURE__*/ new globalThis.RegExp(`^${FINITE_PATTERN}$`);
const isStringNumberRegExp = /*#__PURE__*/ new globalThis.RegExp(`^(?:${FINITE_PATTERN}|Infinity|-Infinity|NaN)$`);
/** @internal */
function isStringFinite(annotations) {
	return isPattern(isStringFiniteRegExp, {
		expected: "a string representing a finite number",
		representation: {
			id: "effect/schema/isStringFinite",
			payload: null
		},
		toJsonSchema: () => ({ pattern: isStringFiniteRegExp.source }),
		...annotations
	});
}
const finiteString = /*#__PURE__*/ appendChecks(string, [/*#__PURE__*/ isStringFinite()]);
const finiteToString = /*#__PURE__*/ new Link(finiteString, numberFromString);
const numberToString = /*#__PURE__*/ new Link(/*#__PURE__*/ new Union$1([finiteString, nonFiniteLiterals]), numberFromString);
/** @internal */
function collectIssues(checks, value, issues, ast, options) {
	for (let i = 0; i < checks.length; i++) {
		const check = checks[i];
		if (check._tag === "FilterGroup") {
			issues = collectIssues(check.checks, value, issues, ast, options);
			if (issues && (options.errors !== "all" || issues[issues.length - 1].filter.aborted)) return issues;
		} else {
			const issue = check.run(value, ast, options);
			if (issue) {
				const filter = new Filter$1(check, issue, value, options);
				if (issues) issues.push(filter);
				else issues = [filter];
				if (options.errors !== "all" || check.aborted) return issues;
			}
		}
	}
	return issues;
}
/** @internal */
function getConstructorDescriptor(ast) {
	if (!isDeclaration(ast)) return void 0;
	const getDescriptor = ast.annotations?.[CONSTRUCTOR_ANNOTATION_KEY];
	return isFunction(getDescriptor) ? getDescriptor(ast.typeParameters) : void 0;
}
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/internal/schema/interpreter.js
const flatMapTransformation = (result, current, f) => isSameExit(result) ? f(current) : flatMapEager(result, f);
function compileTransformation(transformation) {
	const apply = compileTransformationUnsafe(transformation);
	return (result, current, options) => {
		try {
			return apply(result, current, options);
		} catch (error) {
			return die(error);
		}
	};
}
function compileTransformationUnsafe(transformation) {
	if (transformation._tag === "Middleware") return (result, current, options) => {
		const transformed = isSameExit(result) ? transformation.decode(succeed(toOption(current)), options) : transformation.decode(mapEager(result, toOption), options);
		return fromOptionalEffect(transformed);
	};
	const getter = transformation.decode;
	switch (getter._tag) {
		case "Passthrough": return (result, current) => isSameExit(result) ? succeed(current) : result;
		case "Transform": {
			const transform = (value) => value === missing ? missingExit : succeed(getter.transform(value));
			return (result, current) => flatMapTransformation(result, current, transform);
		}
		case "TransformOptional": {
			const transform = (value) => fromOptionExit(getter.transform(toOption(value)));
			return (result, current) => flatMapTransformation(result, current, transform);
		}
		case "TransformEffect": return (result, current, options) => flatMapTransformation(result, current, (value) => value === missing ? missingExit : getter.transform(value, options));
		case "TransformOptionalEffect": return (result, current, options) => flatMapTransformation(result, current, (value) => fromOptionalEffect(getter.transform(toOption(value), options)));
	}
}
const fromOptionalEffect = (effect) => flatMapEager(effect, fromOptionExit);
/** @internal */
const wrapEncoding = (ast, input, options, effect) => catchCause(effect, (cause) => failCauseSync(() => map(cause, (issue) => new Encoding(ast, issue, input, options))));
function makeConstructorParser(descriptor, compile) {
	const transform = compileTransformation(descriptor.link.transformation);
	let sourceParser;
	return (input, options) => {
		if (input === missing) return missingExit;
		if (descriptor.isConstructed(input)) return sameExit;
		const result = (sourceParser ??= compile(descriptor.link.to))(input, options);
		return transform(result, input, options);
	};
}
function withDefault(ast, parser) {
	const defaultValue = ast.context.constructorDefault;
	return (input, options) => {
		if (input !== missing && input !== void 0) return parser(input, options);
		const result = defaultValue;
		if (effectIsExit(result) && result._tag === "Success") {
			const local = parser(result[args], options);
			return isSameExit(local) ? result : local;
		}
		return flatMapEager(wrapEncoding(ast, input, options, result), (value) => {
			const local = parser(value, options);
			return isSameExit(local) ? succeed(value) : local;
		});
	};
}
/** @internal */
function compileField(ast, compile) {
	const parser = compile(ast);
	return ast.context?.constructorDefault === void 0 ? parser : withDefault(ast, parser);
}
/** @internal */
function compile(ast, compile, compileField, base, specialize) {
	if (ast._tag === "Declaration") for (const parameter of ast.typeParameters) compile(parameter);
	const descriptor = compileField ? getConstructorDescriptor(ast) : void 0;
	const parser = descriptor ? makeConstructorParser(descriptor, compile) : base ?? ast.getParser(compile, compileField);
	const checks = ast.checks;
	const links = ast.encoding;
	const transformations = links?.map((link) => compileTransformation(link.transformation));
	const encodingChecks = ast.encodingChecks;
	if (!links && !checks && !encodingChecks) return parser;
	let encodingParsers;
	const parseChecks = (input, options) => {
		let result = parser(input, options);
		try {
			if (encodingChecks && !options.disableChecks) {
				if (effectIsExit(result)) {
					if (result._tag === "Success") {
						const output = isSameExit(result) ? input : result[args];
						if (input !== missing && output !== missing) {
							const issues = collectIssues(encodingChecks, input, void 0, ast, options);
							if (issues) result = fail$1(new Composite(ast, issues, input, options));
						}
					}
				} else result = flatMap(result, (value) => {
					if (input !== missing && value !== missing) {
						const issues = collectIssues(encodingChecks, input, void 0, ast, options);
						if (issues) return fail$1(new Composite(ast, issues, input, options));
					}
					return succeed$1(value);
				});
			}
			if (checks && !options.disableChecks) {
				if (effectIsExit(result)) {
					if (result._tag === "Success") {
						const value = isSameExit(result) ? input : result[args];
						if (value === missing) return result;
						const issues = collectIssues(checks, value, void 0, ast, options);
						if (issues) result = fail$1(new Composite(ast, issues, value, options));
					}
				} else result = flatMap(result, (value) => {
					if (value !== missing) {
						const issues = collectIssues(checks, value, void 0, ast, options);
						if (issues) return fail$1(new Composite(ast, issues, value, options));
					}
					return succeed$1(value);
				});
			}
			return result;
		} catch (error) {
			return die(error);
		}
	};
	const parseLocal = specialize === void 0 ? parseChecks : specialize(parseChecks);
	if (!links) return parseLocal;
	return (input, options) => {
		const parsers = encodingParsers ??= links.map((link) => compile(link.to));
		let current = input;
		let result = parsers[parsers.length - 1](input, options);
		for (let i = links.length - 1; i >= 0; i--) {
			result = transformations[i](result, current, options);
			if (i !== 0) {
				const next = parsers[i - 1];
				if (result._tag === "Success") {
					current = result[args];
					result = next(current, options);
				} else result = flatMapEager(result, (value) => {
					const nextResult = next(value, options);
					return isSameExit(nextResult) ? succeed(value) : nextResult;
				});
			}
		}
		if (result._tag === "Success") {
			const value = result[args];
			const local = parseLocal(value, options);
			return isSameExit(local) ? result : local;
		}
		result = wrapEncoding(ast, input, options, result);
		return flatMapEager(result, (value) => {
			const local = parseLocal(value, options);
			return isSameExit(local) ? succeed(value) : local;
		});
	};
}
const cache = /*#__PURE__*/ new WeakMap();
const decodeChild = (ast) => resolve(ast).parser;
const makeChild = (ast) => resolve(ast).makeEffect;
const makeField = (ast) => compileField(ast, makeChild);
var InterpretedEntry = class {
	ast;
	constructor(ast) {
		this.ast = ast;
	}
	get decodeEffect() {
		return this.cachedDecodeEffect ??= compile(this.ast, decodeChild);
	}
	get parser() {
		return this.decodeEffect;
	}
	get makeEffect() {
		return this.cachedMakeEffect ??= compile(this.ast, makeChild, makeField);
	}
};
/** @internal */
function resolve(ast) {
	const cached = cache.get(ast);
	if (cached !== void 0) return cached;
	const entry = new InterpretedEntry(ast);
	cache.set(ast, entry);
	return entry;
}
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/SchemaParser.js
/**
* Runs schemas against real values.
*
* Schema parsers construct values from schema input, check whether a value
* matches a schema, decode encoded input, and encode decoded values back to
* their external form. This module exposes those operations through several
* result styles, including `Effect`, `Promise`, `Exit`, `Option`, `Result`, and
* synchronous functions that throw. It also contains the lower-level runner that
* walks a schema AST and reports schema failures as `SchemaIssue.Issue` values.
*
* @stability stable
* @since 4.0.0
*/
/**
* Creates an effectful maker for the schema's decoded type side.
*
* **When to use**
*
* Use to construct decoded schema values in `Effect` while preserving
* construction failures as `SchemaIssue.Issue` values in the error channel.
*
* **Details**
*
* The returned function accepts constructor input, applies constructor defaults,
* runs type-side validation unless checks are disabled, and fails with a
* `SchemaIssue.Issue` when construction fails.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
function makeEffect(schema) {
	const ast = schema.ast;
	let entry;
	return (input, options) => constructEffect(entry ??= resolve(toType(ast)), input, constructorParseOptions(options));
}
/**
* Creates a synchronous maker that returns `Option.some` with the constructed
* value on success, or `Option.none` when construction fails with schema issues.
*
* **When to use**
*
* Use when you need to validate schema constructor input and only care whether
* construction succeeds, without exposing `SchemaIssue.Issue` details.
*
* **Gotchas**
*
* Only causes made entirely of schema issues are converted to `Option.none`.
* Causes that contain defects, interruptions, or asynchronous work at this
* synchronous boundary throw an `Error` whose cause is the underlying `Cause`.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
function makeOption(schema) {
	const parser = makeEffect(schema);
	return (input, options) => exitToOption(runSyncExit(parser(input, options)));
}
/**
* Creates a synchronous maker for the schema's decoded type side.
*
* **When to use**
*
* Use to construct decoded schema values synchronously when invalid input
* should throw an `Error` whose cause is `SchemaIssue.Issue`.
*
* **Details**
*
* The returned function constructs a value from constructor input and throws an
* `Error` with the `SchemaIssue.Issue` in its `cause` when construction fails.
* Schema validation failures use the generic message `"Schema validation failed"`.
* Format the `cause` explicitly with `SchemaIssue.makeFormatterDefault()` when
* human-readable details are needed.
*
* **Gotchas**
*
* Causes that contain defects, interruptions, or asynchronous work at this
* synchronous boundary throw an `Error` whose cause is the underlying `Cause`,
* instead of being converted to a schema validation error.
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
function make$2(schema) {
	return makeConstructorSync(toType(schema.ast));
}
/**
* Creates an effectful decoder for `unknown` input.
*
* **When to use**
*
* Use when you need to decode untyped boundary input in an `Effect` whose
* failure channel is `SchemaIssue.Issue`, while preserving transformations
* and service requirements.
*
* **Details**
*
* The returned function succeeds with the schema's decoded `Type` or fails with a
* `SchemaIssue.Issue`. Decoding service requirements are preserved in the returned
* `Effect`. Parse options may be provided when creating the decoder and overridden
* when applying it.
*
* @see {@link decodeEffect} for input already typed as the schema's `Encoded` type
*
* @stability stable
* @category decoding
* @since 4.0.0
*/
function decodeUnknownEffect(schema, options) {
	return withParseOptions(run$1(schema.ast), options);
}
function withParseOptions(parse, options) {
	return options === void 0 ? parse : (input, overrides) => parse(input, overrides ? {
		...options,
		...overrides
	} : options);
}
const getValue = (value) => {
	if (value === missing) return fail$1(new InvalidValue());
	return succeed$1(value);
};
/** @internal */
function run$1(ast) {
	return runWithCompiler(normalCompiler, ast);
}
function parserResult(result, input) {
	if (isSameExit(result)) return succeed$1(input);
	if (!effectIsExit(result)) return flatMapEager(result, getValue);
	return result["~effect/Effect/args"] === missing ? getValue(missing) : result;
}
function runWithCompiler(compiler, ast) {
	let parser;
	return (input, options) => {
		return parserResult((parser ??= compiler(ast))(input, options ?? defaultParseOptions), input);
	};
}
function exitToOption(exit) {
	if (isSuccess(exit)) return some(exit.value);
	getSchemaIssueOrThrow(exit.cause, "Option adapter can only return none for schema issues");
	return none$1();
}
function runSync(effect, message) {
	const exit = runSyncExit(effect);
	if (isSuccess(exit)) return exit.value;
	const issue = getSchemaIssueOrThrow(exit.cause, message);
	throw new Error("Schema validation failed", { cause: issue });
}
const constructorDefectMessage = "Constructor adapter can only throw schema issues";
function throwConstructorDefect(error) {
	throw new Error(constructorDefectMessage, { cause: die$1(error) });
}
function makeConstructorSync(ast) {
	let entry;
	return (input, options) => constructSync(entry ??= resolve(ast), input, options);
}
function constructorParseOptions(options) {
	return options?.disableChecks ? {
		...options.parseOptions,
		disableChecks: true
	} : options?.parseOptions ?? defaultParseOptions;
}
function constructEffect(entry, input, options) {
	return parserResult(entry.makeEffect(input, options), input);
}
function constructSync(entry, input, options) {
	return runSync(constructEffect(entry, input, constructorParseOptions(options)), constructorDefectMessage);
}
/**
* Constructs a class instance from its type-side declaration.
*
* When the declaration has no compiled constructor, the fields are validated first
* and the instance is built outside the parser, so stacks captured by the
* class constructor keep the caller's frames.
*
* @internal
*/
function makeClassSync(ast, input, options, construct) {
	const entry = resolve(ast);
	const descriptor = getConstructorDescriptor(ast);
	if (descriptor === void 0 || entry.make !== void 0 || entry.compiledMakeEffect !== void 0) return constructSync(entry, input, options);
	if (descriptor.isConstructed(input)) return input;
	const fields = constructSync((entry.resolve ?? resolve)(descriptor.link.to), input, options);
	try {
		return construct(fields);
	} catch (error) {
		throwConstructorDefect(error);
	}
}
const normalCompiler = (ast) => resolve(ast).parser;
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/internal/schema/make.js
/** @internal */
const TypeId$3 = "~effect/Schema/Schema";
const RebuildOptions = /*#__PURE__*/ Symbol();
const SchemaProto = {
	[TypeId$3]: TypeId$3,
	get make() {
		const value = make$2(this);
		Object.defineProperty(this, "make", {
			value,
			enumerable: true
		});
		return value;
	},
	get makeEffect() {
		const value = makeEffect(this);
		Object.defineProperty(this, "makeEffect", {
			value,
			enumerable: true
		});
		return value;
	},
	get makeOption() {
		const value = makeOption(this);
		Object.defineProperty(this, "makeOption", {
			value,
			enumerable: true
		});
		return value;
	},
	pipe() {
		return pipeArguments(this, arguments);
	},
	annotate(annotations) {
		return this.rebuild(annotate(this.ast, annotations));
	},
	annotateKey(annotations) {
		return this.rebuild(annotateKey(this.ast, annotations));
	},
	check(...checks) {
		return this.rebuild(appendChecks(this.ast, checks));
	},
	rebuild(ast) {
		return make$1(ast, this[RebuildOptions]);
	}
};
/** @internal */
function make$1(ast, options) {
	function Schema() {}
	const self = Object.setPrototypeOf(Schema, SchemaProto);
	if (options && (Object.hasOwn(options, "name") || Object.hasOwn(options, "length") || Object.hasOwn(options, "__proto__"))) Object.defineProperties(self, Object.getOwnPropertyDescriptors({ ...options }));
	else Object.assign(self, options);
	self[RebuildOptions] = options;
	self.ast = ast;
	return self;
}
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/Struct.js
/**
* Wraps a plain function as a {@link Lambda} value so it can be used with
* {@link map}, {@link mapPick}, and {@link mapOmit}.
*
* **When to use**
*
* Use to create a typed lambda for struct mapping APIs that need type-level
* input and output tracking.
*
* **Details**
*
* The type parameter `L` encodes both the input and output types at the type
* level, allowing the compiler to track how struct value types change. At
* runtime, the returned value is the same function; `lambda` only adjusts the
* type.
*
* **Example** (Wrapping values in arrays)
*
* ```ts import.meta.vitest
* import { pipe, Struct } from "effect"
*
* interface AsArray extends Struct.Lambda {
*   <A>(self: A): Array<A>
*   readonly "~lambda.out": Array<this["~lambda.in"]>
* }
*
* const asArray = Struct.lambda<AsArray>((a) => [a])
* const result = pipe({ x: 1, y: "hello" }, Struct.map(asArray))
* result // => { x: [1], y: ["hello"] }
* ```
*
* @see {@link Lambda} – the type-level interface
* @see {@link map} – apply a lambda to all struct values
* @stability stable
* @category constructors
* @since 4.0.0
*/
const lambda = (f) => f;
({ ...BaseProto });
({ ...BaseProto });
({ ...BaseProto });
({ ...BaseProto });
({ ...BaseProto });
({ ...BaseProto });
({ ...BaseProto });
({ ...BaseProto });
// ../node_modules/.pnpm/effect@4.1.7/node_modules/effect/dist/Schema.js
const TypeId = TypeId$3;
/**
* Creates a schema for a **parametric** type (a generic container such as
* `Array<A>`, `Option<A>`, etc.) by accepting a list of type-parameter schemas
* and a decoder factory.
*
* **When to use**
*
* Use when you are defining a schema for a generic container whose validation
* depends on one or more type-parameter schemas.
*
* **Details**
*
* The outer call `declareConstructor<T, E, Iso>()` fixes the decoded type `T`,
* the encoded type `E`, and the optional iso type. The inner call receives:
* - `typeParameters` — the concrete schemas for each type variable
* - `run` — a factory that, given resolved codecs for each type parameter,
*   returns a parsing function `(u, ast, options) => Effect<T, Issue>`
* - `annotations` — optional metadata
*
* @see {@link declare} for creating schemas for non-parametric types.
*
* **Example** (Schema for a parametric `Box<A>` type)
*
* ```ts import.meta.vitest
* import { Effect, Schema, SchemaIssue, SchemaParser } from "effect"
*
* interface Box<A> {
*   readonly value: A
* }
*
* const isBox = (u: unknown): u is Box<unknown> =>
*   typeof u === "object" && u !== null && "value" in u
*
* const Box = <A extends Schema.Constraint>(item: A) =>
*   Schema.declareConstructor<Box<A["Type"]>, Box<A["Encoded"]>>()(
*     [item],
*     ([itemCodec]) =>
*       (u, ast, options) => {
*         if (!isBox(u)) {
*           return Effect.fail(new SchemaIssue.InvalidType(ast, u, options))
*         }
*         return Effect.map(
*           SchemaParser.decodeUnknownEffect(itemCodec)(u.value, options),
*           (value) => ({ value })
*         )
*       }
*   )
*
* const schema = Box(Schema.Number)
* Effect.runSync(Schema.decodeUnknownEffect(schema)({ value: 1 })) // => { value: 1 }
* ```
*
* @stability stable
* @category constructors
* @since 4.0.0
*/
function declareConstructor() {
	return (typeParameters, run, annotations) => {
		return make(new Declaration(typeParameters.map(getAST), (typeParameters) => run(typeParameters.map((ast) => make(ast))), annotations));
	};
}
/**
* Creates a schema from an AST (Abstract Syntax Tree) node.
*
* **Details**
*
* This is the fundamental constructor for all schemas in the Effect Schema
* library. It takes an AST node and wraps it in a fully-typed schema that
* preserves all type information and provides the complete schema API.
*
* The `make` function is used internally to create all primitive schemas like
* `String`, `Number`, `Boolean`, etc., as well as more complex schemas. It's
* the bridge between the untyped AST representation and the strongly-typed
* schema.
*
* @stability stable
* @category constructors
* @since 3.10.0
*/
const make = make$1;
/**
* Checks whether a value is a `Schema`.
*
* @stability stable
* @category guards
* @since 3.10.0
*/
function isSchema(u) {
	return hasProperty(u, TypeId) && u[TypeId] === TypeId;
}
/**
* Creates a schema for a single literal value (string, number, bigint, boolean, or null).
*
* **Example** (Defining a string literal)
*
* ```ts import.meta.vitest
* import { Schema } from "effect"
*
* const schema = Schema.Literal("hello")
* // Type: Schema.Literal<"hello">
* Schema.decodeSync(schema)("hello") // => "hello"
* ```
*
* @see {@link Literals} for a schema that represents a union of literals.
* @see {@link tag} for a schema that represents a literal value that can be
* used as a discriminator field in tagged unions and has a constructor default.
* @stability stable
* @category constructors
* @since 3.10.0
*/
function Literal(literal) {
	const out = make(new Literal$1(literal), {
		literal,
		transform(to) {
			return out.pipe(decodeTo(Literal(to), {
				decode: transform$1(() => to),
				encode: transform$1(() => literal)
			}));
		}
	});
	return out;
}
/**
* Schema for `string` values. Validates that the input is `typeof` `"string"`.
*
* @stability stable
* @category schemas
* @since 4.0.0
*/
const String$1 = /*#__PURE__*/ make(string);
/**
* Schema for `number` values, including `NaN`, `Infinity`, and `-Infinity`.
*
* **Details**
*
* Default JSON serializer:
*
* - Finite numbers are serialized as numbers.
* - Non-finite values are serialized as strings (`"NaN"`, `"Infinity"`, `"-Infinity"`).
*
* @see {@link Finite} for a schema that excludes non-finite values.
* @stability stable
* @category schemas
* @since 4.0.0
*/
const Number$1 = /*#__PURE__*/ make(number);
/**
* Schema for `boolean` values. Validates that the input is `typeof` `"boolean"`.
*
* **When to use**
*
* Use to validate values that are already JavaScript booleans.
*
* @see {@link BooleanFromBit} for a schema that decodes bit literals `0` or `1` into a boolean
*
* @stability stable
* @category schemas
* @since 4.0.0
*/
const Boolean$1 = /*#__PURE__*/ make(boolean);
function makeStruct(ast, fields) {
	return make(ast, {
		fields,
		mapFields(f, options) {
			const fields = f(this.fields);
			return makeStruct(struct(fields, options?.unsafePreserveChecks ? this.ast.checks : void 0), fields);
		}
	});
}
/**
* Defines a struct schema from a map of field schemas.
*
* **Details**
*
* Each field value is a schema. Use {@link optionalKey} or {@link optional} to
* mark fields as optional, and {@link mutableKey} to mark them as mutable.
* Field definitions are discovered from own enumerable string and symbol
* properties of `fields`. Non-enumerable and inherited definitions are ignored.
*
* The resulting schema's `Type` is a readonly object type with the fields'
* decoded types. The `Encoded` form mirrors the field schemas' encoded types.
* Declared fields on the input may be non-enumerable or inherited and are copied
* to own properties in the output. The `__proto__` field is accepted only when
* it is an own property.
* Parsing does not guarantee that output keys retain their input order.
*
* **Example** (Defining a basic struct)
*
* ```ts import.meta.vitest
* import { Schema } from "effect"
*
* const Person = Schema.Struct({
*   name: Schema.String,
*   age: Schema.Number,
*   email: Schema.optionalKey(Schema.String)
* })
*
* // { readonly name: string; readonly age: number; readonly email?: string }
* type Person = typeof Person.Type
*
* Schema.decodeUnknownSync(Person)({ name: "Alice", age: 30 }) // => { name: "Alice", age: 30 }
* ```
*
* @stability stable
* @category constructors
* @since 3.10.0
*/
function Struct(fields) {
	return makeStruct(struct(fields, void 0), fields);
}
/**
* @category constructors
* @since 4.0.0
*/
const ArraySchema = /*#__PURE__*/ lambda((schema) => make(new Arrays(false, [], [schema.ast]), { value: schema }));
function makeUnion(ast, members) {
	return make(ast, {
		members,
		mapMembers(f, options) {
			const members = f(this.members);
			return makeUnion(union(members, this.ast.options, options?.unsafePreserveChecks ? this.ast.checks : void 0), members);
		}
	});
}
/**
* Creates a union schema from a fixed-length tuple of member schemas. Members
* are tested in order; the first match is returned.
*
* **Details**
*
* Optionally, specify `mode`:
* - `"anyOf"` (default) — matches if any member matches.
* - `"oneOf"` — matches if exactly one member matches.
*
* **Gotchas**
*
* Use an inline tuple or `as const`. Widened arrays, such as `Object.values(...)`
* or `.map(...)` results, and open-ended tuples are unsupported despite being
* accepted by the signature.
*
* **Example** (Defining a string or number union)
*
* ```ts import.meta.vitest
* import { Schema } from "effect"
*
* const schema = Schema.Union([Schema.String, Schema.Number])
*
* Schema.decodeUnknownSync(schema)("hello") // => "hello"
* Schema.decodeUnknownSync(schema)(42) // => 42
* ```
*
* @stability stable
* @category constructors
* @since 3.10.0
*/
function Union(members, options) {
	return makeUnion(union(members, options, void 0), members);
}
/**
* Creates a union schema from a fixed-length tuple of literal values.
*
* **Gotchas**
*
* Use an inline tuple or `as const` to preserve positions for `mapMembers` and
* `transform`. Widened arrays and open-ended tuples are unsupported.
*
* **Example** (Defining status codes)
*
* ```ts import.meta.vitest
* import { Schema } from "effect"
*
* const schema = Schema.Literals(["active", "inactive", "pending"])
* Schema.decodeSync(schema)("active") // => "active"
* ```
*
* @see {@link Literal} for a schema that represents a single literal.
* @stability stable
* @category constructors
* @since 4.0.0
*/
function Literals(literals) {
	const members = literals.map(Literal);
	return make(union(members, void 0, void 0), {
		literals,
		members,
		mapMembers(f) {
			return Union(f(this.members));
		},
		pick(literals) {
			return Literals(literals);
		},
		transform(to) {
			return Union(members.map((member, index) => member.transform(to[index])));
		}
	});
}
function decodeTo(to, transformation) {
	return (from) => {
		return make(decodeTo$1(from.ast, to.ast, transformation ? makeTransformation(transformation) : passthrough()), {
			from,
			to
		});
	};
}
/**
* Attaches a constructor default value to a schema field.
*
* **Details**
*
* Constructor defaults are applied only during `make*`, not during decoding or
* encoding. Failures are represented directly as `SchemaIssue.Issue` values.
*
* **Example** (Defining an optional field with a static default)
*
* ```ts import.meta.vitest
* import { Effect, Schema } from "effect"
*
* const MySchema = Schema.Struct({
*   name: Schema.String.pipe(
*     Schema.optionalKey,
*     Schema.withConstructorDefault(Effect.succeed("anonymous"))
*   )
* })
*
* MySchema.make({}).name // => "anonymous"
* ```
*
* @stability stable
* @category constructors
* @since 3.10.0
*/
function withConstructorDefault(defaultValue) {
	return (schema) => make(withConstructorDefault$1(schema.ast, defaultValue), { schema });
}
/**
* Combines a {@link Literal} schema with {@link withConstructorDefault}, making it ideal
* for discriminator fields in tagged unions. When constructing via `make`, the
* `_tag` field can be omitted and will be filled automatically.
*
* **Example** (Defining a discriminated union tag)
*
* ```ts import.meta.vitest
* import { Schema } from "effect"
*
* const A = Schema.Struct({ _tag: Schema.tag("A"), value: Schema.Number })
*
* // _tag is optional in make, auto-filled to "A"
* const a = A.make({ value: 42 })
* a // => { _tag: "A", value: 42 }
* ```
*
* @see {@link tagDefaultOmit} to also omit the tag during encoding
* @see {@link TaggedStruct} for a shorthand that adds `_tag` automatically
* @stability stable
* @category constructors
* @since 3.10.0
*/
function tag(literal) {
	return Literal(literal).pipe(withConstructorDefault(succeed$1(literal)));
}
/**
* Constructs an `SchemaAST.Link` that describes how a value of type `T` encodes to and decodes from a `To` schema.
* Used when building low-level AST transformations that bridge two schema types.
*
* @stability stable
* @category transforming
* @since 4.0.0
*/
function link() {
	return (encodeTo, transformation) => {
		return new Link(encodeTo.ast, makeTransformation(transformation));
	};
}
globalThis.RegExp;
globalThis.URL;
globalThis.File;
globalThis.URLSearchParams;
globalThis.Uint8Array;
/**
* Schema for `Option<A>` values.
*
* @stability stable
* @category schemas
* @since 3.10.0
*/
function Option(value) {
	const schema = declareConstructor()([value], ([value]) => (input, ast, options) => {
		if (isOption(input)) {
			if (isNone(input)) return succeedNone;
			return mapBothEager(decodeUnknownEffect(value)(input.value, options), {
				onSuccess: some,
				onFailure: (issue) => makeCompositeAtKey(ast, "value", issue, input, options)
			});
		}
		return fail$1(new InvalidType(ast, input, options));
	}, {
		representation: {
			id: "effect/schema/Option",
			payload: null
		},
		expected: "Option",
		toCodec: ([value]) => link()(Union([Struct({
			_tag: Literal("Some"),
			value
		}), Struct({ _tag: Literal("None") })]), transform({
			decode: (e) => e._tag === "None" ? none$1() : some(e.value),
			encode: (o) => isSome(o) ? {
				_tag: "Some",
				value: o.value
			} : { _tag: "None" }
		}))
	});
	return make(schema.ast, { value });
}
const immerable = /*#__PURE__*/ globalThis.Symbol.for("immer-draftable");
const payloadToken = {};
function makeClass(Inherited, identifier, struct$1, annotations, proto) {
	const getClassSchema = getClassSchemaFactory(struct$1, identifier, annotations);
	const ClassTypeId = getClassTypeId(identifier);
	const out = class extends Inherited {
		constructor(...[input, options]) {
			const payload = options?.["~payload"];
			const value = payload?.token === payloadToken ? payload.value : struct$1.make(input ?? {}, options);
			super(value, {
				...options,
				disableChecks: true,
				"~payload": {
					token: payloadToken,
					value
				}
			});
		}
		static [TypeId] = TypeId;
		get [ClassTypeId]() {
			return ClassTypeId;
		}
		static [immerable] = true;
		static identifier = identifier;
		static fields = struct$1.fields;
		static get ast() {
			return getClassSchema(this).ast;
		}
		static pipe() {
			return pipeArguments(this, arguments);
		}
		static rebuild(ast) {
			return getClassSchema(this).rebuild(ast);
		}
		static make(input, options) {
			return makeClassSync(toType(getClassSchema(this).ast), input ?? {}, options, (fields) => makeClassTrusted(this, fields));
		}
		static makeOption(input, options) {
			return makeOption(getClassSchema(this))(input ?? {}, options);
		}
		static makeEffect(input, options) {
			return getClassSchema(this).makeEffect(input ?? {}, options);
		}
		static annotate(annotations) {
			return this.rebuild(annotate(this.ast, annotations));
		}
		static annotateKey(annotations) {
			return this.rebuild(annotateKey(this.ast, annotations));
		}
		static check(...checks) {
			return this.rebuild(appendChecks(this.ast, checks));
		}
		static extend(identifier) {
			return (schema, annotations) => {
				const extension = isStruct(schema) ? schema : Struct(schema);
				const fields = {
					...struct$1.fields,
					...extension.fields
				};
				const ast = struct(fields, struct$1.ast.checks, { identifier });
				return makeClass(this, identifier, makeStruct(appendChecks(ast, extension.ast.checks), fields), annotations, proto);
			};
		}
		static mapFields(f, options) {
			return struct$1.mapFields(f, options);
		}
	};
	if (proto !== void 0) Object.assign(out.prototype, proto(identifier));
	return out;
}
/**
* Constructs a class instance from fields that were already validated against
* the class struct, without running the constructor's schema pass.
*
* @internal
*/
function makeClassTrusted(self, fields) {
	return new self(fields, { "~payload": {
		token: payloadToken,
		value: fields
	} });
}
function getClassTransformation(self) {
	return new Transformation(transform$1((input) => makeClassTrusted(self, input)), passthrough$1());
}
function getClassTypeId(identifier) {
	return `~effect/Schema/Class/${identifier}`;
}
function getClassSchemaFactory(from, identifier, annotations) {
	let memo;
	return (self) => {
		if (memo !== void 0) return memo;
		const ClassTypeId = getClassTypeId(identifier);
		const isClassValue = (input) => input instanceof self || hasProperty(input, ClassTypeId);
		const transformation = getClassTransformation(self);
		return memo = decodeTo(make(new Declaration([from.ast], () => (input, ast, options) => {
			return isClassValue(input) ? succeed$1(input) : fail$1(new InvalidType(ast, input, options));
		}, {
			identifier,
			[CONSTRUCTOR_ANNOTATION_KEY]: ([from]) => ({
				isConstructed: isClassValue,
				link: new Link(from, transformation)
			}),
			toCodec: ([from]) => new Link(from.ast, transformation),
			toEquivalence: ([from]) => from,
			toFormatter: ([from]) => (t) => `${self.identifier}(${from(t)})`,
			[SENTINELS_ANNOTATION_KEY]: collectSentinels(from.ast),
			...annotations
		})), transformation)(from);
	};
}
function isStruct(schema) {
	return isSchema(schema);
}
/**
* Creates a schema-backed class whose constructor validates input against a
* {@link Struct} schema. Construction throws an `Error` with a
* `SchemaIssue.Issue` in its `cause` on invalid input.
*
* **When to use**
*
* Use when you need a schema-backed data class with validated construction,
* schema-derived decoding/encoding, and class-style methods or inheritance.
*
* **Details**
*
* Pass the desired class type as the first type parameter. The second optional
* type parameter can be used to add nominal brands.
*
* The `identifier` is the schema's stable runtime name. It is exposed on the
* class, stored in the schema AST, and used to label diagnostics and generated
* references as well as to format class instances.
*
* It also derives a runtime marker that recognizes instances across hot module
* reloads, where `instanceof` can fail because the constructor has been
* replaced. The identifier is explicit because the outer JavaScript class name
* is not available while the `extends` expression is evaluated and may change
* through renaming or minification.
*
* **Gotchas**
*
* To subclass a `Schema.Class`, use `Base.extend<Self>(...)`, even when only
* adding methods or getters. Pass `{}` for the fields when none are added.
* Plain `class Child extends Base` is unsupported.
*
* Passing `disableChecks: true` skips filters and checks, not parsing of types
* and structure. Wrong types and shapes are still rejected, and constructor
* defaults still apply.
*
* **Example** (Defining a basic class)
*
* ```ts import.meta.vitest
* import { Schema } from "effect"
*
* class Person extends Schema.Class<Person>("Person")({
*   name: Schema.String,
*   age: Schema.Number
* }) {}
*
* const alice = new Person({ name: "Alice", age: 30 })
* alice.name // => "Alice"
* String(alice) // => "Person({\"name\":\"Alice\",\"age\":30})"
* ```
*
* **Example** (Extending a class)
*
* ```ts import.meta.vitest
* import { Schema } from "effect"
*
* class Animal extends Schema.Class<Animal>("Animal")({
*   name: Schema.String
* }) {}
*
* class Dog extends Animal.extend<Dog>("Dog")({
*   breed: Schema.String
* }) {}
*
* const dog = new Dog({ name: "Rex", breed: "Labrador" })
* dog.name // => "Rex"
* dog.breed // => "Labrador"
* ```
*
* @see {@link TaggedClass} for adding a `_tag` literal field to the class schema
* @see {@link Error} for defining schema-backed error classes
* @see {@link TaggedError} for defining tagged schema-backed error classes
*
* @stability stable
* @category constructors
* @since 3.10.0
*/
const Class = (identifier) => (schema, annotations) => {
	const struct = isStruct(schema) ? schema : Struct(schema);
	return makeClass(Class$1, identifier, struct, annotations, (identifier) => ({ toString() {
		return `${identifier}(${format$1({ ...this })})`;
	} }));
};
// ../node_modules/.pnpm/@effected+shell@0.3.3_effect@4.1.7/node_modules/@effected/shell/internal/raw.js
/**
* The control operators that end a segment, `"newline"` standing for an
* unquoted line break.
*
* @internal
*/
const SHELL_OPERATORS = [
	"&&",
	"||",
	";",
	";;",
	";&",
	";;&",
	"|",
	"|&",
	"&",
	"newline"
];
/**
* The redirection operators. A file-descriptor prefix (`2>&1`) is recorded
* separately as the redirection's `fd`.
*
* @internal
*/
const SHELL_REDIRECTION_OPERATORS = [
	">",
	">>",
	">|",
	">&",
	"<",
	"<>",
	"<&",
	"<<",
	"<<-",
	"<<<",
	"&>",
	"&>>"
];
/**
* Every diagnostic the engine records. None of them is a failure: each one
* rides on a script that was still produced.
*
* @internal
*/
const SHELL_DIAGNOSTIC_CODES = [
	"UnterminatedSingleQuote",
	"UnterminatedDoubleQuote",
	"UnterminatedAnsiCQuote",
	"UnterminatedCommandSubstitution",
	"UnterminatedBacktick",
	"UnterminatedProcessSubstitution",
	"UnterminatedParameterExpansion",
	"UnterminatedArrayAssignment",
	"UnterminatedHeredoc",
	"EmptyParameterExpansion",
	"InvalidAnsiCEscape",
	"UnterminatedArithmetic",
	"UnterminatedSubscript",
	"ExpansionInHeredocDelimiter",
	"QuotedSubstitutionInExpansion",
	"QuotedCloserInExpansion",
	"MissingRedirectionTarget",
	"EmptyCommand",
	"DiagnosticLimitReached"
];
/**
* The words that are reserved in command position and precede or close
* around a command rather than naming one. Shared by the lexer (an assignment
* may follow one) and `ShellCommand` (which skips them).
*
* @internal
*/
const SHELL_RESERVED_WORDS = [
	"!",
	"{",
	"}",
	"if",
	"then",
	"elif",
	"else",
	"fi",
	"do",
	"done",
	"while",
	"until",
	"esac",
	"coproc"
];
/**
* The offset past any backslash-newlines at `i`. bash removes them in
* `shell_getc`, before it tokenizes, so every lookahead that joins two
* characters into one token (`$[`, `((`, `<<-`, `NAME[`) reads through them.
*
* @internal
*/
const skipContinuations = (source, i, limit = source.length) => {
	let at = i;
	while (at + 1 < limit && source[at] === "\\" && source[at + 1] === "\n") at += 2;
	return at;
};
/**
* `text` without its backslash-newlines. Other escapes stay as written.
*
* @internal
*/
const removeContinuations = (text) => {
	if (!text.includes("\\\n")) return text;
	let out = "";
	let run = 0;
	let i = 0;
	while (i < text.length) {
		if (text[i] !== "\\") {
			i += 1;
			continue;
		}
		if (text[i + 1] === "\n") {
			out += text.slice(run, i);
			run = i + 2;
		}
		i += 2;
	}
	return out + text.slice(run);
};
// ../node_modules/.pnpm/@effected+shell@0.3.3_effect@4.1.7/node_modules/@effected/shell/ShellWordPart.js
/**
* Unquoted text with no expansion in it.
*
* @remarks
* `value` has backslash escapes removed and backslash-newline line
* continuations dropped, as the shell does: `b\ c` has the value `b c`.
*
* @public
*/
var ShellBarePart = class extends Class("ShellBarePart")({
	kind: tag("bare"),
	start: Number$1,
	end: Number$1,
	raw: String$1,
	value: String$1
}) {};
/**
* A single-quoted string, `'…'`. Everything inside is literal.
*
* @public
*/
var ShellSingleQuotedPart = class extends Class("ShellSingleQuotedPart")({
	kind: tag("singleQuoted"),
	start: Number$1,
	end: Number$1,
	raw: String$1,
	value: String$1
}) {};
/**
* An ANSI-C quoted string, `$'…'`.
*
* @remarks
* `value` is decoded with bash's escape table (`\n`, `\t`, `\xHH`, `\uHHHH`,
* `\cX`, octal and the rest). A byte escape decodes to the code point of that
* byte, and a NUL ends the string, as in bash.
*
* @public
*/
var ShellAnsiCPart = class extends Class("ShellAnsiCPart")({
	kind: tag("ansiC"),
	start: Number$1,
	end: Number$1,
	raw: String$1,
	value: String$1
}) {};
/**
* A command substitution: `$(…)` (`style` `"dollar"`) or a backtick pair
* (`style` `"backtick"`).
*
* @remarks
* `body` is the command text the shell runs, kept opaque, and
* `bodyStart`/`bodyEnd` the offsets of the text between the delimiters in
* the parsed source. To inspect the commands it would run, parse it:
* `ShellSyntax.parse(part.body)`.
*
* For `$(…)` the body is exactly the source between the delimiters, so the
* nested script's offsets are relative to `bodyStart`. For a backtick pair it
* is that source after bash's backtick escape removal: a backslash before
* `$`, a backtick or a backslash is dropped, and inside double quotes one
* before `"` too. That is what makes a backtick pair nested inside another
* one, written with escaped backticks, visible to the nested parse. Offsets
* in a nested parse of a backtick body map back to `bodyStart` only when the
* body holds no such escape.
*
* @public
*/
var ShellCommandSubstitutionPart = class extends Class("ShellCommandSubstitutionPart")({
	kind: tag("commandSubstitution"),
	start: Number$1,
	end: Number$1,
	raw: String$1,
	style: Literals(["dollar", "backtick"]),
	body: String$1,
	bodyStart: Number$1,
	bodyEnd: Number$1
}) {};
/**
* A process substitution, `<(…)` or `>(…)`.
*
* @remarks
* `body` is the command text between the parentheses, kept opaque; parse it
* with `ShellSyntax.parse(part.body)` to inspect it.
*
* @public
*/
var ShellProcessSubstitutionPart = class extends Class("ShellProcessSubstitutionPart")({
	kind: tag("processSubstitution"),
	start: Number$1,
	end: Number$1,
	raw: String$1,
	direction: Literals(["<", ">"]),
	body: String$1,
	bodyStart: Number$1,
	bodyEnd: Number$1
}) {};
/**
* A command or process substitution: a body of shell text a caller can parse
* to find the commands it would run.
*
* @public
*/
const ShellSubstitutionPart = Union([ShellCommandSubstitutionPart, ShellProcessSubstitutionPart]);
/**
* A parameter expansion: `$NAME`, a positional or special parameter (`$1`,
* `$@`, `$?`), or a braced `${…}` (`braced` `true`).
*
* @remarks
* `expression` is the text after `$`, or between the braces, kept opaque:
* `${x:-default}` has the expression `x:-default`. `substitutions` lists the
* command and process substitutions directly inside a braced expression, so
* neither `${x:-$(cmd)}` nor `${x:-<(cmd)}` can hide a command from a caller
* that inspects them.
*
* @public
*/
var ShellVariablePart = class extends Class("ShellVariablePart")({
	kind: tag("variable"),
	start: Number$1,
	end: Number$1,
	raw: String$1,
	braced: Boolean$1,
	expression: String$1,
	substitutions: ArraySchema(ShellSubstitutionPart)
}) {};
/**
* Arithmetic: the expansion `$((…))` or its legacy spelling `$[…]`, or the
* arithmetic command `((…))` (`command` `true`), which is a whole word of its
* segment.
*
* @remarks
* `body` is the expression between the parentheses or brackets, kept opaque,
* and `substitutions` the command and process substitutions directly inside
* it; `raw` tells the spellings apart. Inside arithmetic `<<` is a shift,
* never a heredoc, so neither `(( x = 1 << 2 ))` nor `echo $[1 << 2]` hides a
* line after it. A `((` whose second parenthesis closes without a
* `)` right after it, as in `((cmd) )`, is two subshells and is lexed as
* groups instead.
*
* @public
*/
var ShellArithmeticPart = class extends Class("ShellArithmeticPart")({
	kind: tag("arithmetic"),
	start: Number$1,
	end: Number$1,
	raw: String$1,
	command: Boolean$1,
	body: String$1,
	bodyStart: Number$1,
	bodyEnd: Number$1,
	substitutions: ArraySchema(ShellSubstitutionPart)
}) {};
/**
* An expansion that can sit inside double quotes or an unquoted heredoc
* body: a parameter, a command substitution or an arithmetic expansion.
*
* @public
*/
const ShellExpansionPart = Union([
	ShellVariablePart,
	ShellCommandSubstitutionPart,
	ShellArithmeticPart
]);
/**
* A double-quoted string, `"…"`, or a locale-translated `$"…"`
* (`localized` `true`).
*
* @remarks
* `value` has the double-quote escapes removed (`\"`, `\\`, `\$`, a
* backtick, a line continuation) and keeps each expansion's source text in
* place. `expansions` lists those expansions; a double-quoted part is
* literal only when it has none.
*
* @public
*/
var ShellDoubleQuotedPart = class extends Class("ShellDoubleQuotedPart")({
	kind: tag("doubleQuoted"),
	start: Number$1,
	end: Number$1,
	raw: String$1,
	value: String$1,
	localized: Boolean$1,
	expansions: ArraySchema(ShellExpansionPart)
}) {};
/**
* Unquoted pathname-expansion syntax: `*`, `?` or a bracket expression
* `[…]`. A run of adjacent glob syntax is one part.
*
* @public
*/
var ShellGlobPart = class extends Class("ShellGlobPart")({
	kind: tag("glob"),
	start: Number$1,
	end: Number$1,
	raw: String$1
}) {};
/**
* A span brace expansion would rewrite, such as `{commit,}` or `{1..3}`.
*
* @remarks
* Marked because the shell expands it before running the command:
* `git {commit,}` runs `git commit`, so the word must never read as the
* literal `{commit,}`. A brace pair is marked only when a `,` or `..` sits
* directly inside it; `{}` and `{a}` stay bare. Quoted text and expansions
* inside the span are part of it; `substitutions` lists the command and
* process substitutions among them, so `{a,$(cmd)}` cannot hide `cmd`.
*
* @public
*/
var ShellBracePart = class extends Class("ShellBracePart")({
	kind: tag("brace"),
	start: Number$1,
	end: Number$1,
	raw: String$1,
	substitutions: ArraySchema(ShellSubstitutionPart)
}) {};
/**
* A tilde prefix the shell would expand: `~`, `~user`, `~+` or `~-` at the
* start of a word, or after `=` or `:` in an assignment value.
*
* @remarks
* `user` is the text after the tilde (empty for a bare `~`).
*
* @public
*/
var ShellTildePart = class extends Class("ShellTildePart")({
	kind: tag("tilde"),
	start: Number$1,
	end: Number$1,
	raw: String$1,
	user: String$1
}) {};
/**
* Text the lexer could not classify: an unterminated quote or substitution
* running to the end of the input, an array value's `(…)` (in an assignment,
* or an assignment builtin's argument such as `declare -A h=([k]=1)`), the
* `[ … ]` subscript of a command-position word starting `NAME[` that is not
* an assignment (`a[1<<2]`, `a[$(cmd)]=1`), or the empty target of a
* redirection with nothing after it.
*
* @remarks
* An opaque part makes its word non-literal, so a guard cannot read it as a
* command name. A script holding one also carries a diagnostic, except for
* an array assignment's value and a closed subscript. `substitutions` lists
* the complete command and process substitutions found inside it: an array
* value's elements are lexed as words, so `x=($(cmd))` lists `cmd`, and a
* subscript's substitutions are listed the same way.
*
* @public
*/
var ShellOpaquePart = class extends Class("ShellOpaquePart")({
	kind: tag("opaque"),
	start: Number$1,
	end: Number$1,
	raw: String$1,
	substitutions: ArraySchema(ShellSubstitutionPart)
}) {};
/**
* One part of a {@link ShellWord}, discriminated on `kind`.
*
* @public
*/
const ShellWordPart = Union([
	ShellBarePart,
	ShellSingleQuotedPart,
	ShellDoubleQuotedPart,
	ShellAnsiCPart,
	ShellVariablePart,
	ShellCommandSubstitutionPart,
	ShellArithmeticPart,
	ShellProcessSubstitutionPart,
	ShellGlobPart,
	ShellBracePart,
	ShellTildePart,
	ShellOpaquePart
]);
// ../node_modules/.pnpm/@effected+shell@0.3.3_effect@4.1.7/node_modules/@effected/shell/ShellWord.js
/**
* One word of a command line, as written.
*
* @remarks
* `raw` is the source slice `[start, end)`, backslash-newlines included;
* `joined` is that text as bash tokenizes it, with them removed. `parts`
* record how each piece of it is quoted or expanded. `literal` is what the
* shell would pass for the word, and is read only when nothing in it would
* be expanded.
*
* This is deliberately not core `CommandLine`'s word type: analyzer output
* describes untrusted text and must not be handed straight to a spawner.
* Anything to run goes through `CommandLine` after validation.
*
* @public
*/
var ShellWord = class extends Class("ShellWord")({
	kind: tag("word"),
	start: Number$1,
	end: Number$1,
	raw: String$1,
	parts: ArraySchema(ShellWordPart)
}) {
	/**
	* `raw` with its backslash-newlines removed, as bash removes them before
	* it reads a token.
	*
	* @remarks
	* Match a pattern against this, never against `raw`: the parse joins
	* `\⏎` wherever it sits (`[\⏎[` is `[[`, `$\⏎{!x}` is `${!x}`), and a
	* pattern over `raw` misses the split spelling. A `\⏎` survives where
	* bash keeps it at the word's top level: inside a single-quoted or
	* ANSI-C (`$'…'`) part, and after an escaping backslash (`a\\⏎b` keeps
	* its newline). Inside any other part, a substitution, expansion, brace
	* span or array value, every `\⏎` is removed, quoted text included,
	* although bash keeps one inside single quotes there: re-parse a
	* substitution's `body` for its exact reading. Quotes and other escapes
	* stay as written.
	*/
	get joined() {
		let out = "";
		let cursor = 0;
		for (const part of this.parts) {
			if (part.kind !== "singleQuoted" && part.kind !== "ansiC") continue;
			const from = part.start - this.start;
			out += removeContinuations(this.raw.slice(cursor, from)) + this.raw.slice(from, part.end - this.start);
			cursor = part.end - this.start;
		}
		return out + removeContinuations(this.raw.slice(cursor));
	}
	/**
	* The word's value after quote removal, when it contains no expansion.
	*
	* @remarks
	* `Some` only when every part is `bare`, `singleQuoted`, `ansiC`, or
	* `doubleQuoted` with no expansions, so a guard can compare it with
	* `"git"` safely: the shell would pass exactly this string. Any variable,
	* substitution, glob, brace, tilde or opaque part makes it `None`, because
	* the shell would rewrite the word before the command saw it. ANSI-C
	* escapes are decoded.
	*/
	get literal() {
		let value = "";
		for (const part of this.parts) switch (part.kind) {
			case "bare":
			case "singleQuoted":
			case "ansiC":
				value += part.value;
				break;
			case "doubleQuoted":
				if (part.expansions.length > 0) return none$1();
				value += part.value;
				break;
			default: return none$1();
		}
		return some(value);
	}
};
// ../node_modules/.pnpm/@effected+shell@0.3.3_effect@4.1.7/node_modules/@effected/shell/ShellAssignment.js
/**
* A `NAME=value` or `NAME+=value` prefix of a simple command.
*
* @remarks
* Only the words before the command name are assignments; a `FOO=1` after
* it is an ordinary argument. `name` includes any array subscript
* (`arr[0]`), which is read as bash reads it: a matched `[ … ]` holding
* spaces, newlines, `#` or `<<` as plain text. `subscript` lists the command
* and process substitutions inside it (`arr[$(cmd)]=1`), which
* `ShellScript.substitutions` reaches. `value` is the word after `=`, lexed as
* bash lexes an assignment value: no pathname or brace expansion, and a tilde after `=` or
* `:` is marked. An empty value is an empty word whose `literal` is
* `Some("")`. An array value, `arr=(a b)`, is one `opaque` part.
* `raw` is the source text, backslash-newlines included; `joined` removes
* them, as bash does before it reads a token.
*
* @public
*/
var ShellAssignment = class extends Class("ShellAssignment")({
	name: String$1,
	append: Boolean$1,
	value: ShellWord,
	subscript: ArraySchema(ShellSubstitutionPart),
	start: Number$1,
	end: Number$1,
	raw: String$1
}) {
	/**
	* `raw` with its backslash-newlines removed, as bash removes them before
	* it reads a token: `a\⏎[x]=1` is `a[x]=1`.
	*
	* @remarks
	* The name, subscript and operator are joined throughout, and the value
	* as {@link ShellWord.joined} joins it. Match a pattern against this,
	* never against `raw`.
	*/
	get joined() {
		return removeContinuations(this.raw.slice(0, this.value.start - this.start)) + this.value.joined;
	}
};
// ../node_modules/.pnpm/@effected+shell@0.3.3_effect@4.1.7/node_modules/@effected/shell/ShellAssignmentBuiltin.js
/** The five builtins, and whether each reads `+` options (`declare +i`). */
const BUILTINS = /* @__PURE__ */ new Map([
	["declare", true],
	["typeset", true],
	["local", true],
	["export", false],
	["readonly", false]
]);
/**
* The options and operands of an assignment builtin, `declare`, `typeset`,
* `local`, `export` or `readonly`, as bash reads them; `ShellCommand`'s
* `assignmentBuiltin`.
*
* @remarks
* `options` and `operands` are the command's `args`, split as the builtin's
* `internal_getopt` splits them, after quote removal: options are the words
* before the first operand that start `-` (or `+`, for `declare`, `typeset`
* and `local`; `export +x` is an operand) and are more than that one
* character. `--` ends the options and is in neither list; a lone `-` is the
* first operand, as is the first word that is neither. So `declare y=1 -i`
* has no option: bash assigns `y` and rejects `-i` as a name.
*
* `resolved` is `false` when a word in option position has no literal
* (`declare "$o" y`, `declare -[i] y`): bash expands it before the builtin
* reads options, so it may be an option or several, or vanish. It and every
* word after it are then in `operands`, any of which may be an option, and a
* guard must treat the options as unknown.
*
* `associativeFrom` is the index in `operands` from which bash reads an
* array value's keys as strings rather than arithmetic, as an associative
* array's. bash decides it by scanning the words as written, before
* expansion and before the builtin parses options (`fix_assignment_words`):
* every operand after a word whose text, with backslash-newlines removed,
* starts `-` and holds an `A`. So `declare -x"A"`, `declare -- -A` and
* `declare y=1 -A` mark the operands after them, though getopt reads no
* `-A` option in the last two, while a quoted, escaped or expanded `-A`
* (`"-A"`, `\-A`, `$o`), a `+A` and an `-A` after the value mark none, so
* `declare "-A" x=([k]=1)` evaluates `k` as arithmetic. `None` when no
* operand is marked, and always when the command word is not written bare
* or a wrapper (`command declare`) runs it, since bash then scans nothing.
*
* @public
*/
var ShellAssignmentBuiltin = class extends Class("ShellAssignmentBuiltin")({
	builtin: Literals([
		"declare",
		"typeset",
		"local",
		"export",
		"readonly"
	]),
	options: ArraySchema(ShellWord),
	operands: ArraySchema(ShellWord),
	resolved: Boolean$1,
	associativeFrom: Option(Number$1)
}) {};
/**
* Read an assignment builtin's arguments: `None` when `name` is not one of
* the five. `word` is the command's name word as written, `args` the words
* after it, and `wrapped` whether a wrapper ran it. Not exported from the
* package; `ShellCommand.assignmentBuiltin` calls it.
*/
const readAssignmentBuiltin = (name, word, args, wrapped) => {
	const plus = BUILTINS.get(name);
	if (plus === void 0) return none$1();
	const options = [];
	let resolved = true;
	let first = 0;
	for (; first < args.length; first += 1) {
		const literal = args[first].literal;
		if (isNone(literal)) {
			resolved = false;
			break;
		}
		const value = literal.value;
		if (value === "--") {
			first += 1;
			break;
		}
		if (value.length < 2 || value[0] !== "-" && (!plus || value[0] !== "+")) break;
		options.push(args[first]);
	}
	let associativeFrom = none$1();
	if (!wrapped && word?.joined === name) {
		const marker = args.findIndex((arg) => {
			const text = arg.joined;
			return text.startsWith("-") && text.includes("A", 1);
		});
		if (marker !== -1) {
			const from = Math.max(marker + 1, first) - first;
			if (from < args.length - first) associativeFrom = some(from);
		}
	}
	return some(ShellAssignmentBuiltin.make({
		builtin: name,
		options,
		operands: args.slice(first),
		resolved,
		associativeFrom
	}));
};
// ../node_modules/.pnpm/@effected+shell@0.3.3_effect@4.1.7/node_modules/@effected/shell/ShellHeredoc.js
/**
* `text` with the leading tabs of every line removed. A line ends at a line
* feed only, as bash reads a heredoc line, where a multiline `^` would also
* match after a carriage return.
*/
const stripLeadingTabs$1 = (text) => text.split("\n").map((line) => line.replace(/^\t+/, "")).join("\n");
/**
* The body of a heredoc, attached as the target of the `<<` or `<<-`
* redirection that introduced it.
*
* @remarks
* `body` is the source slice `[start, end)`: the lines after the command
* line, up to (not including) the delimiter line. The segmenter skips it, so
* an operator inside a heredoc body is never split on. `delimiter` is the
* delimiter word after quote removal, and `quoted` is whether any part of
* it was quoted, which makes the body literal. An unquoted body is subject
* to expansion, so `expansions` lists the parameters, command substitutions
* and arithmetic in it; a quoted body has none. `stripTabs` marks `<<-`,
* whose leading tabs bash removes: `text` is the body with them removed, and
* `joined` the body as bash reads it, backslash-newlines joined.
* `terminated` is `false` when no delimiter line was found and the body runs
* to the end of the input.
*
* @public
*/
var ShellHeredoc = class extends Class("ShellHeredoc")({
	kind: tag("heredoc"),
	delimiter: String$1,
	quoted: Boolean$1,
	stripTabs: Boolean$1,
	body: String$1,
	start: Number$1,
	end: Number$1,
	terminated: Boolean$1,
	expansions: ArraySchema(ShellExpansionPart)
}) {
	/**
	* The body as the command reads it: with leading tabs removed from every
	* line for `<<-`, otherwise the body unchanged.
	*/
	get text() {
		return this.stripTabs ? stripLeadingTabs$1(this.body) : this.body;
	}
	/**
	* The body as bash reads its lines: for an unquoted delimiter, with its
	* backslash-newlines removed; for a quoted one, `text`.
	*
	* @remarks
	* bash joins a line ending in `\⏎` to the next before it reads an
	* unquoted body, and keeps the `\⏎` in a quoted one, which is literal.
	* An escaped backslash before a newline (`\\⏎`) is no continuation, and
	* other escapes stay as written, as {@link ShellWord.joined} keeps them.
	* For `<<-` the leading tabs come off each joined line, so a continued
	* line keeps its own (`\tA\⏎\tB` reads `A\tB`), where `text` strips
	* each physical line. Match a pattern against this, never against `body`:
	* `$\⏎{x}` in an unquoted body is the expansion `${x}`.
	*/
	get joined() {
		if (this.quoted) return this.text;
		const joined = removeContinuations(this.body);
		return this.stripTabs ? stripLeadingTabs$1(joined) : joined;
	}
};
// ../node_modules/.pnpm/@effected+shell@0.3.3_effect@4.1.7/node_modules/@effected/shell/ShellRedirection.js
/**
* The redirection operators.
*
* @remarks
* `>`, `>>`, `>|` (clobber), `>&` (duplicate output), `<`, `<>`
* (read-write), `<&` (duplicate input), `<<` and `<<-` (heredocs), `<<<`
* (here-string), `&>` and `&>>` (stdout and stderr together). A
* file-descriptor prefix is not part of the operator: `2>&1` is `fd` 2,
* operator `>&`, target `1`.
*
* @public
*/
const ShellRedirectionOperator = Literals(SHELL_REDIRECTION_OPERATORS);
/**
* One redirection of a simple command.
*
* @remarks
* `fd` is the file-descriptor prefix when one is written (`2>`), `None`
* otherwise. `target` is a {@link ShellHeredoc} for `<<` and `<<-` and a
* {@link ShellWord} for every other operator, discriminated on `kind`. The
* one exception is a `<<` inside a `((` the lexer had to treat as two
* subshells, where it may be an arithmetic shift: there it takes a word
* target and opens no heredoc, so no line after it is hidden. A
* redirection with nothing after it records a diagnostic, and its target is
* an empty word holding one zero-width `opaque` part, so it has no literal.
* `start` and `end` span the fd, the operator and the target word (a
* heredoc's body lies elsewhere in the source).
*
* @public
*/
var ShellRedirection = class extends Class("ShellRedirection")({
	fd: Option(Number$1),
	operator: ShellRedirectionOperator,
	target: Union([ShellWord, ShellHeredoc]),
	start: Number$1,
	end: Number$1
}) {};
// ../node_modules/.pnpm/@effected+shell@0.3.3_effect@4.1.7/node_modules/@effected/shell/ShellSegment.js
/**
* The control operators that join one segment to the next.
*
* @remarks
* `&&`, `||`, `;`, `|`, `|&` (pipe stdout and stderr), `&` (background), the
* `case` terminators `;;`, `;&` and `;;&`, and `"newline"` for an unquoted
* line break.
*
* @public
*/
const ShellOperator = Literals(SHELL_OPERATORS);
/**
* One simple command of a script.
*
* @remarks
* `assignments` are the leading `NAME=value` words, `words` the command name
* and its arguments, and `redirections` every redirection wherever it sits on
* the line. `operator` is the control operator joining this segment to the
* next, `None` for a last segment with nothing after it.
*
* Parentheses end a segment without being operators: the operator a segment
* reports is the next control operator after it, so in
* `(cd dir; make) && git commit` the `make` segment reports `&&`.
* `groupDepth` is the number of `(` open where the segment starts. A segment
* with no word, assignment or redirection is never produced.
*
* `start` and `end` span the segment's tokens in the source, excluding its
* operator and any heredoc body.
*
* @public
*/
var ShellSegment = class extends Class("ShellSegment")({
	words: ArraySchema(ShellWord),
	assignments: ArraySchema(ShellAssignment),
	redirections: ArraySchema(ShellRedirection),
	operator: Option(ShellOperator),
	groupDepth: Number$1,
	start: Number$1,
	end: Number$1
}) {
	/**
	* The heredocs this segment's `<<` and `<<-` redirections introduced, in
	* source order.
	*/
	get heredocs() {
		const heredocs = [];
		for (const redirection of this.redirections) if (redirection.target.kind === "heredoc") heredocs.push(redirection.target);
		return heredocs;
	}
};
// ../node_modules/.pnpm/@effected+shell@0.3.3_effect@4.1.7/node_modules/@effected/shell/ShellCommand.js
const none = /* @__PURE__ */ new Set();
const WRAPPERS = /* @__PURE__ */ new Map([
	["sudo", {
		short: "aCcDghpRrTtUu",
		flags: "ABbEeHiKklNnPSsVv",
		long: /* @__PURE__ */ new Set([
			"auth-type",
			"close-from",
			"login-class",
			"chdir",
			"group",
			"host",
			"prompt",
			"chroot",
			"role",
			"type",
			"command-timeout",
			"other-user",
			"user"
		]),
		longFlags: /* @__PURE__ */ new Set([
			"askpass",
			"background",
			"bell",
			"preserve-env",
			"edit",
			"set-home",
			"help",
			"login",
			"remove-timestamp",
			"reset-timestamp",
			"list",
			"non-interactive",
			"no-update",
			"preserve-groups",
			"stdin",
			"shell",
			"version",
			"validate"
		]),
		stopShort: "",
		stopLong: none,
		keepShort: "",
		assignments: "sudo",
		dashAlone: false
	}],
	["env", {
		short: "aCuPLU",
		flags: "i0v",
		long: /* @__PURE__ */ new Set([
			"argv0",
			"chdir",
			"unset",
			"env0-from"
		]),
		longFlags: /* @__PURE__ */ new Set([
			"ignore-environment",
			"null",
			"block-signal",
			"default-signal",
			"ignore-signal",
			"list-signal-handling",
			"debug",
			"help",
			"version"
		]),
		stopShort: "S",
		stopLong: /* @__PURE__ */ new Set(["split-string"]),
		keepShort: "",
		assignments: "env",
		dashAlone: true
	}],
	["command", {
		short: "",
		flags: "p",
		long: none,
		longFlags: none,
		stopShort: "",
		stopLong: none,
		keepShort: "vV",
		assignments: "none",
		dashAlone: false
	}],
	["exec", {
		short: "a",
		flags: "cl",
		long: none,
		longFlags: none,
		stopShort: "",
		stopLong: none,
		keepShort: "",
		assignments: "none",
		dashAlone: false
	}],
	["nohup", {
		short: "",
		flags: "",
		long: none,
		longFlags: /* @__PURE__ */ new Set(["help", "version"]),
		stopShort: "",
		stopLong: none,
		keepShort: "",
		assignments: "none",
		dashAlone: false
	}],
	["time", {
		short: "fo",
		flags: "ahlpqvV",
		long: /* @__PURE__ */ new Set(["format", "output"]),
		longFlags: /* @__PURE__ */ new Set([
			"append",
			"help",
			"portability",
			"quiet",
			"verbose",
			"version"
		]),
		stopShort: "",
		stopLong: none,
		keepShort: "",
		assignments: "shell",
		dashAlone: false
	}]
]);
/**
* A long option name as `getopt_long` resolves it: an exact match wins, then
* a unique prefix of one known name. No match, or a prefix of more than one
* name, is `"unknown"`: the tool rejects it, and the analyzer cannot tell
* whether it would have taken an argument.
*/
const longOption = (spec, name) => {
	const kind = (option) => spec.stopLong.has(option) ? "stop" : spec.long.has(option) ? "argument" : "flag";
	if (spec.stopLong.has(name) || spec.long.has(name) || spec.longFlags.has(name)) return kind(name);
	let found;
	for (const set of [
		spec.stopLong,
		spec.long,
		spec.longFlags
	]) for (const option of set) {
		if (!option.startsWith(name)) continue;
		if (found !== void 0) return "unknown";
		found = option;
	}
	return found === void 0 || name === "" ? "unknown" : kind(found);
};
const RESERVED = new Set(SHELL_RESERVED_WORDS);
/** Words that open a compound command, after which `coproc NAME` names the coprocess. */
const COMPOUND_HEADS = /* @__PURE__ */ new Set([
	"{",
	"if",
	"while",
	"until",
	"for",
	"select",
	"case",
	"[["
]);
/**
* The word's text when it is one bare, unescaped part: the only form in
* which the shell recognizes a reserved word.
*/
const keyword = (word) => {
	if (word === void 0) return void 0;
	const [only, ...rest] = word.parts;
	if (only === void 0 || rest.length > 0 || only.kind !== "bare" || removeContinuations(only.raw) !== only.value) return void 0;
	return only.value;
};
/** The arithmetic command `((…))`: a whole word that runs no command. */
const isArithmeticCommand = (word) => {
	const [only, ...rest] = word?.parts ?? [];
	return only !== void 0 && rest.length === 0 && only.kind === "arithmetic" && only.command;
};
/** `"[["` for a bare `[[` word, `"(("` for an arithmetic command, else `undefined`. */
const conditionalName = (word) => keyword(word) === "[[" ? "[[" : isArithmeticCommand(word) ? "((" : void 0;
const startsCompound = (word) => {
	const value = keyword(word);
	return value !== void 0 && COMPOUND_HEADS.has(value) || isArithmeticCommand(word);
};
/**
* An assignment as the shell reads one in prefix position, for a word the
* lexer read outside command position (`time`'s GNU options, say): an unquoted
* `NAME=` or `NAME[…]=`, once its backslash-newlines are gone. The lexer's own
* command-position words reach `ShellSegment.assignments` and never come here.
*/
const SHELL_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;
const isShellAssignment = (word) => SHELL_ASSIGNMENT.test(removeContinuations(word.raw));
/**
* The literal text a word starts with, after quote removal, up to its first
* part the shell would expand. The whole word when it is literal.
*/
const literalPrefix = (word) => {
	let prefix = "";
	for (const part of word.parts) if (part.kind === "bare" || part.kind === "singleQuoted" || part.kind === "ansiC") prefix += part.value;
	else if (part.kind === "doubleQuoted" && part.expansions.length === 0) prefix += part.value;
	else break;
	return prefix;
};
/** The last path segment: `/usr/bin/env` is `env`. */
const basename = (name) => name.slice(name.lastIndexOf("/") + 1);
/**
* Skip, from `from`, the words before a command name that do not name one,
* pushing the words of every `[[ … ]]` and `((…))` among them to `evaluated`:
* reserved words, `[[ … ]]`, the arithmetic command `((…))`, the heads of
* `for NAME`, `select NAME`, `function NAME` and `coproc NAME`, and
* assignments. The shell lets a compound command's closing word be followed
* directly by `then`, `do` or `{`, so `if [[ -n x ]] then git commit; fi`
* is one segment whose command is `git`.
*/
const skipPrefix = (words, from, evaluated) => {
	let index = from;
	while (index < words.length) {
		const word = words[index];
		const value = keyword(word);
		if (value === "[[") {
			let close = index + 1;
			while (close < words.length && keyword(words[close]) !== "]]") close += 1;
			evaluated.push(...words.slice(index, close + 1));
			if (close === words.length) return index;
			index = close + 1;
			continue;
		}
		if (value === "for" || value === "select") {
			if (isArithmeticCommand(words[index + 1])) {
				evaluated.push(words[index + 1]);
				index += 2;
				continue;
			}
			const after = keyword(words[index + 2]);
			if (words[index + 1] !== void 0 && (after === "do" || after === "{")) {
				index += 2;
				continue;
			}
			return index;
		}
		if (value === "function") {
			index += 2;
			continue;
		}
		if (value === "coproc") {
			index += 1;
			if (!startsCompound(words[index]) && startsCompound(words[index + 1])) index += 1;
			continue;
		}
		if (value !== void 0 && RESERVED.has(value) || isArithmeticCommand(word)) {
			if (isArithmeticCommand(word)) evaluated.push(word);
			index += 1;
			continue;
		}
		if (isShellAssignment(word)) {
			index += 1;
			continue;
		}
		return index;
	}
	return words.length;
};
/**
* Whether `word` may reach the wrapper as more or fewer than one argv word:
* an unquoted expansion, brace, glob or opaque part word-splits or expands to
* several, and so does a `@` expansion in double quotes (`"$@"`,
* `"${a[@]}"`). Bare, quoted and ANSI-C text, a tilde and any other
* double-quoted expansion (`"$v"`, `"$*"`) stay one word.
*/
const mayNotBeOneWord = (word) => word?.parts.some((part) => {
	switch (part.kind) {
		case "bare":
		case "singleQuoted":
		case "ansiC":
		case "tilde": return false;
		case "doubleQuoted": return part.expansions.some((expansion) => expansion.kind === "variable" && expansion.expression.includes("@"));
		default: return true;
	}
}) === true;
/**
* Whether `word` is exactly `--` after quote removal: `"maybe"` when it has
* no literal and its literal prefix could still grow into one.
*/
const endOfArgs = (word) => {
	if (word === void 0) return "no";
	if (isSome(word.literal)) return word.literal.value === "--" ? "yes" : "no";
	return "--".startsWith(literalPrefix(word)) ? "maybe" : "no";
};
/** Skip a wrapper's options (and, for `sudo`/`env`, its assignments) from `index`. */
const skipOptions = (words, from, spec) => {
	let index = from;
	let options = true;
	while (index < words.length) {
		const word = words[index];
		if (spec.assignments === "shell" && isShellAssignment(word)) {
			index += 1;
			continue;
		}
		const prefix = literalPrefix(word);
		const option = options && prefix.startsWith("-");
		const assignment = spec.assignments === "env" || spec.assignments === "sudo" && prefix[0] !== "/" && prefix[0] !== "=";
		if (!option && assignment && prefix.includes("=")) {
			if (spec.assignments === "sudo") {
				const end = endOfArgs(words[index - 1]);
				if (end === "maybe") return {
					kind: "unknown",
					index
				};
				if (end === "yes") return {
					kind: "next",
					index
				};
			}
			if (mayNotBeOneWord(word)) return {
				kind: "unknown",
				index
			};
			if (spec.assignments === "env") options = false;
			index += 1;
			continue;
		}
		const literal = word.literal;
		if (isNone(literal)) return {
			kind: "next",
			index
		};
		const value = literal.value;
		if (option) {
			if (value === "--") {
				options = false;
				index += 1;
				continue;
			}
			if (value === "-") {
				if (!spec.dashAlone) return {
					kind: "next",
					index
				};
				index += 1;
				continue;
			}
			if (value.startsWith("--")) {
				const equals = value.indexOf("=");
				const resolved = longOption(spec, equals === -1 ? value.slice(2) : value.slice(2, equals));
				if (resolved === "stop" || resolved === "unknown") return {
					kind: "unknown",
					index
				};
				if (equals === -1 && resolved === "argument") {
					if (mayNotBeOneWord(words[index + 1])) return {
						kind: "unknown",
						index
					};
					index += 2;
				} else index += 1;
				continue;
			}
			let consumed = 1;
			for (let k = 1; k < value.length; k += 1) {
				const short = value[k];
				if (spec.stopShort.includes(short)) return {
					kind: "unknown",
					index
				};
				if (spec.keepShort.includes(short)) return { kind: "keep" };
				if (spec.short.includes(short)) {
					if (k === value.length - 1) consumed = 2;
					break;
				}
				if (!spec.flags.includes(short)) return {
					kind: "unknown",
					index
				};
			}
			if (consumed === 2 && mayNotBeOneWord(words[index + 1])) return {
				kind: "unknown",
				index
			};
			index += consumed;
			continue;
		}
		if (value === "-" && spec.dashAlone) {
			index += 1;
			continue;
		}
		return {
			kind: "next",
			index
		};
	}
	return {
		kind: "next",
		index
	};
};
/**
* The command a segment runs, resolved from its words.
*
* @remarks
* `name` is the literal command name after the words that name no command
* are skipped (see {@link ShellCommand.reservedWords}) and wrappers
* unwrapped, and `args` are the words after it. `wrappers` lists the wrapper
* commands unwrapped on the way, outermost first, as written, so
* `sudo env FOO=1 git commit` resolves to `git` with `wrappers`
* `["sudo", "env"]`.
*
* A segment whose only command is a `[[ … ]]` or an arithmetic command
* `((…))` resolves to the name `[[` or `((`, with the words after it as
* `args`: bash evaluates it, and evaluation can run a command that no
* substitution shows (`[[ 'a[$(cmd)]' -eq 0 ]]` runs `cmd`), so a guard
* needs a name to refuse. Run straight into `then` or `do` in the same
* segment (`if [[ x ]] then git commit; fi`) it is skipped, and the command
* after it is the name.
*
* `evaluated` lists the words of every `[[ … ]]` and arithmetic command
* `((…))` the segment evaluates, in source order, whether skipped on the way
* to the name or the name itself: each `[[ … ]]` from `[[` to its `]]` (to
* the segment's end when it has none), each `((…))` as its one word,
* `for ((…))` included. So `if [[ x -eq 0 ]] then git commit; fi` names
* `git`, with the `[[`, `x`, `-eq`, `0` and `]]` words in `evaluated`, and a
* guard refuses arithmetic tests by reading it rather than the segment's
* words. The segmenter splits a `[[ … ]]` on `&&`, `||` and `(`, so its
* later operands sit in later segments, outside this list: follow an
* unclosed one into them.
*
* Two shapes resolve to `None`, and a guard must tell them apart by `args`:
*
* - **No command at all**, with no args: a segment with no words, or only
*   words that run nothing, such as `fi`, `}`, `done` or the assignments of
*   `FOO=$(cmd)`. Any substitution inside one is still listed by
*   `ShellScript.substitutions`.
* - **A command the analyzer cannot name**, with `args` the words from the
*   one resolution stopped at, inclusive: a command word with no literal
*   (`$GIT commit` gives the args `$GIT`, `commit`), an `env -S` string, or
*   a wrapper option its table does not know (`env --i FOO git` gives the
*   args `--i`, `FOO`, `git`).
*
* `name` is the word as written: `/usr/bin/git` stays `/usr/bin/git`, so
* compare its last path segment. Wrappers are matched by that segment, so
* `/usr/bin/env git` unwraps. Commands that take a command string
* (`bash -c`, `eval`, `xargs`, `find -exec`) are reported as their own name.
*
* @public
*/
var ShellCommand = class ShellCommand extends Class("ShellCommand")({
	segment: ShellSegment,
	name: Option(String$1),
	args: ArraySchema(ShellWord),
	wrappers: ArraySchema(String$1),
	evaluated: ArraySchema(ShellWord)
}) {
	/**
	* The wrapper commands {@link ShellCommand.fromSegment} unwraps.
	*
	* @remarks
	* `sudo` (sudo 1.9's options and `NAME=value` words), `env` (GNU
	* coreutils 9.x, whose `-a NAME` / `--argv0` is new in 9.x, with BSD's
	* `-P DIR` and FreeBSD's `-L` and `-U`, `-`, and `NAME=value` words),
	* `command` (`-p`), `exec` (`-a NAME`, `-c`, `-l`), `nohup` and `time`
	* (the reserved word's `-p`, GNU and BSD `time`'s options, and unquoted
	* assignments, since `time` is a reserved word). Each option table is the
	* union of those implementations, so no option one of them reads with an
	* argument is read as a flag.
	*
	* Options are read as `getopt_long` reads them: a long option is its
	* exact name or a unique prefix of one (`env --unse FOO` is `--unset`,
	* `sudo --us root` is `--user`), clustered short options end at the
	* first that takes an argument, and an option the table does not know,
	* or a prefix of more than one name (`env --i`), stops resolution with no
	* name, since it may take the word after it. `env` reads options up to
	* `--` or its first other word, and from there every word holding an `=`
	* is an assignment, so `env -- -x=1 git` and `env =x git` unwrap to `git`
	* while `env A=1 -i git` runs `-i`; a lone `-` is skipped without ending
	* the options, as BSD `env` reads it. `sudo` reads a `NAME=value` word
	* among its options, but never one whose first character is `/` or `=`,
	* and never one right after an argv word that is exactly `--`, an
	* option's value included, so `sudo /opt/x=1/git`, `sudo =x` and
	* `sudo -p -- A=1 git` run that word. A `NAME=value` word counts after
	* quote removal for `env` and `sudo`, as they read their argv, so
	* `env "FOO=a b" git` unwraps to `git`; a quoted option (`env "-i"`) is an
	* option too. A word a wrapper steps over, an option's separate value or a
	* `NAME=value` word, that may not reach it as exactly one argv word stops
	* resolution with no name: an unquoted expansion, brace or glob
	* (`env -u $v git`, `exec -a {x,y} git`), or a double-quoted `"$@"`, since
	* bash splits it and the wrapper may run a word the analyzer never sees.
	* A double-quoted `"$v"` is one word, so `env -u "$v" git` unwraps. A
	* wrapper is recognized by its last path segment, so `/usr/bin/env`
	* unwraps. `command -v` and `command -V` only look a name up, so they do
	* not unwrap: the command is `command`. `env -S` splits a string into a command line, which is not
	* modelled, so resolution stops with no name. Other wrappers (`nice`,
	* `xargs`, `timeout`, `stdbuf`) are reported as the command.
	*/
	static wrapperNames = [...WRAPPERS.keys()];
	/**
	* The reserved words skipped before a command name.
	*
	* @remarks
	* `!`, `{`, `}`, `if`, `then`, `elif`, `else`, `fi`, `do`, `done`,
	* `while`, `until`, `esac` and `coproc`, recognized only when written
	* bare. They precede (or close around) a command, so skipping them finds
	* the command in `if git diff --quiet; then git commit; fi`.
	*
	* Also skipped, because the shell lets a compound command's closing word
	* run straight into `then`, `do` or `{`: a whole `[[ … ]]`, the arithmetic
	* command `((…))`, `for NAME` and `select NAME` when `do` or `{` follows
	* (and `for ((…))`), `function NAME`, the `NAME` of `coproc NAME` before a
	* compound command, and unquoted assignments after any of these. So
	* `if [[ -n x ]] then FOO=1 git commit; fi` resolves to `git`. A
	* `for NAME in WORDS` list and a `case WORD in` head name no command and
	* are reported as `for` and `case`.
	*/
	static reservedWords = SHELL_RESERVED_WORDS;
	/**
	* The command as an assignment builtin, `declare`, `typeset`, `local`,
	* `export` or `readonly`: its `args` split into options and operands as
	* bash reads them, and where its array values' keys become strings.
	*
	* @remarks
	* `Some` when `name` is exactly one of the five, wrapped or not (a path
	* such as `/bin/export` names no builtin), and `None` otherwise. Read the
	* options from it rather than from `args`: `declare y=1 -i` has no `-i`
	* option, and a word that may expand to one leaves `resolved` `false`.
	* Read the keys from `associativeFrom`, never from the options: bash
	* marks them from the words as written, so `declare -- -A x=([k]=1)`
	* keeps `k` a string while `declare "-A" x=([k]=1)` evaluates it as
	* arithmetic. See {@link ShellAssignmentBuiltin}.
	*
	* @example
	* ```ts
	* import { ShellCommand, ShellSyntax } from "@effected/shell";
	* import { Option } from "effect";
	*
	* const [segment] = ShellSyntax.parse("declare -ix -- -A y=1").segments;
	* const view = Option.getOrThrow(ShellCommand.fromSegment(segment!).assignmentBuiltin);
	* console.log(view.options.map((w) => w.raw), view.operands.map((w) => w.raw), view.associativeFrom);
	* // => [ '-ix' ] [ '-A', 'y=1' ] { _id: 'Option', _tag: 'Some', value: 1 }
	* ```
	*/
	get assignmentBuiltin() {
		if (isNone(this.name)) return none$1();
		const words = this.segment.words;
		const word = words[words.length - this.args.length - 1];
		return readAssignmentBuiltin(this.name.value, word, this.args, this.wrappers.length > 0);
	}
	/**
	* Resolve the command a segment runs.
	*
	* @example
	* ```ts
	* import { ShellCommand, ShellSyntax } from "@effected/shell";
	* import { Option } from "effect";
	*
	* const [segment] = ShellSyntax.parse("sudo -u root FOO=1 git commit -m wip").segments;
	* const command = ShellCommand.fromSegment(segment!);
	* console.log(Option.getOrUndefined(command.name), command.wrappers);
	* // => git [ 'sudo' ]
	* ```
	*
	* @param segment - The segment to resolve.
	* @returns The resolved command; pure and total.
	*/
	static fromSegment(segment) {
		const words = segment.words;
		const wrappers = [];
		const evaluated = [];
		const resolved = (name, args) => ShellCommand.make({
			segment,
			name,
			args,
			wrappers,
			evaluated
		});
		let from = 0;
		let index = skipPrefix(words, from, evaluated);
		for (;;) {
			const word = words[index];
			if (word === void 0) {
				for (let k = from; k < words.length; k += 1) {
					const test = conditionalName(words[k]);
					if (test !== void 0) return resolved(some(test), words.slice(k + 1));
				}
				return resolved(none$1(), []);
			}
			const literal = word.literal;
			if (isNone(literal)) return resolved(none$1(), words.slice(index));
			const spec = WRAPPERS.get(basename(literal.value));
			if (spec === void 0) return resolved(literal, words.slice(index + 1));
			const step = skipOptions(words, index + 1, spec);
			if (step.kind === "keep") return resolved(literal, words.slice(index + 1));
			wrappers.push(literal.value);
			if (step.kind === "unknown") return resolved(none$1(), words.slice(step.index));
			from = step.index;
			index = basename(literal.value) === "time" ? skipPrefix(words, step.index, evaluated) : step.index;
		}
	}
};
// ../node_modules/.pnpm/@effected+shell@0.3.3_effect@4.1.7/node_modules/@effected/shell/ShellComment.js
/**
* A comment, from an unquoted `#` at the start of a word to the end of its
* line.
*
* @remarks
* `text` is everything after the `#`, excluding the line break. A `#` inside
* a word (`a#b`) is ordinary text, as in bash.
*
* @public
*/
var ShellComment = class extends Class("ShellComment")({
	text: String$1,
	start: Number$1,
	end: Number$1
}) {};
// ../node_modules/.pnpm/@effected+shell@0.3.3_effect@4.1.7/node_modules/@effected/shell/ShellDiagnostic.js
/**
* What a {@link ShellDiagnostic} reports.
*
* @remarks
* - `UnterminatedSingleQuote`, `UnterminatedDoubleQuote`,
*   `UnterminatedAnsiCQuote`, `UnterminatedCommandSubstitution`,
*   `UnterminatedBacktick`, `UnterminatedProcessSubstitution`,
*   `UnterminatedParameterExpansion`, `UnterminatedArrayAssignment`: a
*   construct ran to the end of the input. Its text became an `opaque` part
*   from its opener to the end.
* - `UnterminatedArithmetic`: a `((`, `$((` or `$[` arithmetic expression
*   ran to the end of the input. Its text became an `opaque` part.
* - `ExpansionInHeredocDelimiter`: a heredoc delimiter holds a `$(`, `$((`,
*   `$[`, `${`, backtick, `<(` or `>(`. bash reads the word as a matched pair
*   and rebuilds a `$( … )` from its parse, so the delimiter line cannot be
*   known. No body is read, and the lines after it are reported as commands.
* - `QuotedSubstitutionInExpansion`: a `$` or a backtick reaches a `${…}`,
*   an arithmetic expression (`$((…))`, `((…))`, `$[…]`) or a subscript
*   quoted: inside a `'…'` run, a `$'…'` run (after decoding), a `"…"` run
*   (a literal `$`, not the `$` of an expansion such as `$HOME` or `$$`) or
*   after a backslash, or a bare `$` stands before an escaped `(` or
*   backtick (`$\(`), which removing the backslash turns into `$(`. bash
*   honours that quoting only to find the closer: inside a double-quoted or
*   heredoc `${…}`, in arithmetic and in an indexed array's key it removes
*   the quotes and reads the text again, so the `$` joins whatever follows
*   it: `echo "${x:-'$(cmd)'}"`, `echo "${x:-"$"(cmd)}"`,
*   `"${x:-$'\x24(cmd)'}"` and `x=([\$\(cmd\)]=1)` each run `cmd`. Which
*   operator and quoting keep the text literal, and what the `$` joins, are
*   not modelled, so every such `$` is reported, whatever follows it, and no
*   substitution part is placed for it.
* - `QuotedCloserInExpansion`: a `'…'` or `$'…'` run inside an expansion
*   that sits in double quotes or a heredoc body holds a `}` or `]` with no
*   opener before it, or leaves a `"`, `${` or `$[` open (`'}'`, `'"'`,
*   `'${'`; a balanced `'${y:-v}'` is not reported). The parse follows bash's
*   default mode, which honours the
*   quote while it looks for the closer. POSIX mode (`set -o posix`, or an
*   inherited `POSIXLY_CORRECT`) takes that `'` for an ordinary character, so
*   in `echo "${x:-'}"; cmd; echo "'}"` the first `}` closes the expansion and
*   `cmd` runs, where the default mode runs nothing.
* - `UnterminatedSubscript`: the `[` subscript of a command-position word
*   starting `NAME[` has no matching `]`. bash reads that subscript as a
*   matched pair to the end of the input, so the word became an `opaque`
*   part to the end.
* - `UnterminatedHeredoc`: no delimiter line ended a heredoc body; the body
*   runs to the end of the input.
* - `EmptyParameterExpansion`: `${}`, which bash rejects as a bad
*   substitution.
* - `InvalidAnsiCEscape`: a `\u` or `\U` escape in `$'…'` above U+10FFFF;
*   it is kept as written.
* - `MissingRedirectionTarget`: a redirection operator with no word after it.
* - `EmptyCommand`: a control operator with no command before it, as in
*   `&& ls`, which bash rejects as a syntax error.
* - `DiagnosticLimitReached`: the parse recorded its limit of 1000
*   diagnostics and dropped the rest. Always the last diagnostic when
*   present.
*
* @public
*/
const ShellDiagnosticCode = Literals(SHELL_DIAGNOSTIC_CODES);
const MESSAGES = {
	UnterminatedSingleQuote: "single-quoted string is not closed",
	UnterminatedDoubleQuote: "double-quoted string is not closed",
	UnterminatedAnsiCQuote: "ANSI-C quoted string ($'…') is not closed",
	UnterminatedCommandSubstitution: "command substitution ($(…)) is not closed",
	UnterminatedBacktick: "backtick command substitution is not closed",
	UnterminatedProcessSubstitution: "process substitution is not closed",
	UnterminatedParameterExpansion: "braced parameter expansion is not closed",
	UnterminatedArrayAssignment: "array assignment is not closed",
	UnterminatedArithmetic: "arithmetic expression is not closed",
	UnterminatedSubscript: "array subscript ([ … ]) is not closed",
	ExpansionInHeredocDelimiter: "heredoc delimiter holds an expansion, so its body cannot be found",
	QuotedSubstitutionInExpansion: "a quoted or escaped $ or backtick inside an expansion may open a substitution bash still runs",
	QuotedCloserInExpansion: "a quoted run inside a double-quoted expansion holds syntax POSIX-mode bash would act on",
	UnterminatedHeredoc: "heredoc has no delimiter line",
	EmptyParameterExpansion: "parameter expansion is empty",
	InvalidAnsiCEscape: "escape names a code point above U+10FFFF",
	MissingRedirectionTarget: "redirection has no target",
	EmptyCommand: "control operator has no command before it",
	DiagnosticLimitReached: "too many diagnostics; the rest were dropped"
};
/**
* Something a parse could not finish or found malformed, with the span it
* concerns.
*
* @remarks
* A diagnostic never replaces a result: `ShellSyntax.parse` always returns a
* script, and records diagnostics beside it. A guard should treat a script
* with diagnostics as input it cannot vouch for.
*
* `offset` and `length` are UTF-16 offsets into the parsed source, the same
* positional core every kit format package's diagnostics carry, so the pair
* satisfies `@effected/source`'s `SourceRange` and its `LineIndex` turns
* `offset` into an LSP-style line and character.
*
* @public
*/
var ShellDiagnostic = class extends Class("ShellDiagnostic")({
	code: ShellDiagnosticCode,
	offset: Number$1,
	length: Number$1
}) {
	/**
	* A human-readable description, derived from `code` when read.
	*/
	get message() {
		return MESSAGES[this.code];
	}
};
// ../node_modules/.pnpm/@effected+shell@0.3.3_effect@4.1.7/node_modules/@effected/shell/internal/ansiC.js
const SIMPLE_ESCAPES = {
	a: "\x07",
	b: "\b",
	e: "\x1B",
	E: "\x1B",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "	",
	v: "\v",
	"\\": "\\",
	"'": "'",
	"\"": "\"",
	"?": "?"
};
const isOctal = (c) => c !== void 0 && c >= "0" && c <= "7";
const isHex = (c) => c !== void 0 && (c >= "0" && c <= "9" || c >= "a" && c <= "f" || c >= "A" && c <= "F");
/**
* Decode `source[from, to)`, the text between `$'` and the closing `'`.
*
* @remarks
* Follows bash's `$'…'` table: `\a \b \e \E \f \n \r \t \v \\ \' \" \?`,
* octal `\nnn` (one to three digits, masked to a byte), `\xHH` (one or two
* hex digits), `\uHHHH` (one to four), `\UHHHHHHHH` (one to eight) and `\cX`
* (a control character). A byte escape decodes to the code point of that
* byte, not to a UTF-8 sequence. An escape bash does not know keeps its
* backslash. A NUL ends the string, as it does in bash, whose strings are C
* strings: everything after it is dropped. A `\u` or `\U` escape above
* U+10FFFF is kept as written and reported, so `String.fromCodePoint` is
* never handed a value it would throw on.
*
* @internal
*/
const decodeAnsiC = (source, from, to) => {
	let value = "";
	const invalid = [];
	let run = from;
	let i = from;
	while (i < to) {
		if (source[i] !== "\\") {
			i += 1;
			continue;
		}
		value += source.slice(run, i);
		const next = i + 1 < to ? source[i + 1] : void 0;
		if (next === void 0) {
			value += "\\";
			i += 1;
			run = i;
			continue;
		}
		const simple = SIMPLE_ESCAPES[next];
		if (simple !== void 0) {
			value += simple;
			i += 2;
			run = i;
			continue;
		}
		if (isOctal(next)) {
			let j = i + 1;
			let code = 0;
			while (j < to && j < i + 4 && isOctal(source[j])) {
				code = code * 8 + (source.charCodeAt(j) - 48);
				j += 1;
			}
			code &= 255;
			if (code === 0) return {
				value,
				invalid
			};
			value += String.fromCharCode(code);
			i = j;
			run = i;
			continue;
		}
		if (next === "x" || next === "u" || next === "U") {
			const max = next === "x" ? 2 : next === "u" ? 4 : 8;
			let j = i + 2;
			while (j < to && j < i + 2 + max && isHex(source[j])) j += 1;
			if (j === i + 2) {
				value += source.slice(i, j);
				i = j;
				run = i;
				continue;
			}
			const code = Number.parseInt(source.slice(i + 2, j), 16);
			if (code === 0) return {
				value,
				invalid
			};
			if (code > 1114111) {
				invalid.push({
					offset: i,
					length: j - i
				});
				value += source.slice(i, j);
			} else value += String.fromCodePoint(code);
			i = j;
			run = i;
			continue;
		}
		if (next === "c") {
			const target = i + 2 < to ? source[i + 2] : void 0;
			if (target === void 0) {
				value += "\\c";
				i += 2;
				run = i;
				continue;
			}
			const code = target === "?" ? 127 : target.toUpperCase().charCodeAt(0) & 31;
			if (code === 0) return {
				value,
				invalid
			};
			value += String.fromCharCode(code);
			i += 3;
			run = i;
			continue;
		}
		value += `\\${next}`;
		i += 2;
		run = i;
	}
	value += source.slice(run, to);
	return {
		value,
		invalid
	};
};
// ../node_modules/.pnpm/@effected+shell@0.3.3_effect@4.1.7/node_modules/@effected/shell/internal/heredoc.js
/**
* Whether `source[i]` ends an unquoted word: a blank, a line break or a shell
* metacharacter. A `\r` ends a word only as the first half of `\r\n`.
*
* @internal
*/
const endsWord = (source, i) => {
	switch (source[i]) {
		case " ":
		case "	":
		case "\n":
		case ";":
		case "&":
		case "|":
		case "(":
		case ")":
		case "<":
		case ">": return true;
		case "\r": return source[i + 1] === "\n";
		default: return false;
	}
};
/**
* Read the delimiter word after `<<` / `<<-` (blanks already skipped).
*
* @remarks
* No expansion is performed on the word, matching bash: the delimiter is the
* word after quote removal, and quoting any part of it makes the body
* literal. A backslash-newline is removed, not quoted, outside single quotes.
* Returns `undefined` when no word starts at `i`. It never scans a nested
* body: a word holding an opener stops there, `opaque`.
*
* @internal
*/
const readHeredocDelimiter = (source, i, limit) => {
	let delimiter = "";
	let quoted = false;
	let j = skipContinuations(source, i, limit);
	const opaque = () => ({
		delimiter,
		quoted,
		end: j,
		opaque: true
	});
	const opensProcess = (at) => {
		const c = source[at];
		if (c !== "<" && c !== ">") return false;
		const open = skipContinuations(source, at + 1, limit);
		return open < limit && source[open] === "(";
	};
	const opensDollar = (at) => {
		const open = skipContinuations(source, at + 1, limit);
		if (open >= limit) return false;
		const c = source[open];
		return c === "(" || c === "{" || c === "[";
	};
	while (j < limit && !endsWord(source, j)) {
		const c = source[j];
		if (c === "`" || c === "$" && opensDollar(j)) return opaque();
		if (c === "$") {
			const open = skipContinuations(source, j + 1, limit);
			if (open < limit && source[open] === "'") {
				quoted = true;
				let close = open + 1;
				while (close < limit && source[close] !== "'") close += source[close] === "\\" ? 2 : 1;
				const stop = Math.min(close, limit);
				delimiter += decodeAnsiC(source, open + 1, stop).value;
				j = stop === limit ? limit : stop + 1;
				continue;
			}
			if (open < limit && source[open] === "\"") {
				j = open;
				continue;
			}
		}
		if (c === "'") {
			quoted = true;
			const close = source.indexOf("'", j + 1);
			const stop = close === -1 || close >= limit ? limit : close;
			delimiter += source.slice(j + 1, stop);
			j = stop === limit ? limit : stop + 1;
			continue;
		}
		if (c === "\"") {
			quoted = true;
			j += 1;
			while (j < limit && source[j] !== "\"") {
				const d = source[j];
				const next = source[j + 1];
				if (d === "`" || d === "$" && opensDollar(j)) return opaque();
				if (d === "\\" && j + 1 < limit && next === "\n") {
					j += 2;
					continue;
				}
				if (d === "\\" && j + 1 < limit && (next === "\"" || next === "\\" || next === "$" || next === "`")) {
					delimiter += next;
					j += 2;
					continue;
				}
				delimiter += d;
				j += 1;
			}
			if (j < limit) j += 1;
			continue;
		}
		if (c === "\\") {
			if (source[j + 1] === "\n" && j + 1 < limit) {
				j += 2;
				continue;
			}
			quoted = true;
			if (j + 1 < limit) delimiter += source[j + 1];
			j += 2;
			continue;
		}
		delimiter += c;
		j += 1;
	}
	if (j < limit && opensProcess(j)) return opaque();
	if (delimiter === "" && !quoted) return void 0;
	return {
		delimiter,
		quoted,
		end: Math.min(j, limit),
		opaque: false
	};
};
const stripLeadingTabs = (line) => {
	let k = 0;
	while (k < line.length && line.charCodeAt(k) === 9) k += 1;
	return k === 0 ? line : line.slice(k);
};
/**
* Whether the line ending just before `lineEnd` ends in an odd run of
* backslashes, so its newline is a continuation.
*/
const endsInContinuation = (source, lineStart, lineEnd) => {
	let count = 0;
	for (let k = lineEnd - 1; k >= lineStart && source[k] === "\\"; k -= 1) count += 1;
	return count % 2 === 1;
};
/**
* Consume the bodies of the pending heredocs, in order, starting at `p` (the
* offset just after the newline that ended their command line).
*
* @remarks
* Each body runs to the first line equal to its delimiter; for `<<-`, leading
* tabs are stripped from the line before comparing. A trailing `\r` is
* stripped too, so a CRLF delimiter line ends the body. Under an unquoted
* delimiter a backslash-newline joins two lines before the comparison, as
* bash's `read_secondary_line` does, so `E\⏎ND` ends a `<<END` body; under a
* quoted one it does not. A body with no delimiter line runs to `limit`,
* unterminated. Linear: every line is visited once.
*
* @internal
*/
const consumeHeredocBodies = (source, p, limit, pending) => {
	const bodies = [];
	let position = p;
	for (const { delimiter, stripTabs, quoted } of pending) {
		const bodyStart = position;
		let lineStart = position;
		let found = false;
		while (lineStart < limit) {
			let newline = source.indexOf("\n", lineStart);
			let lineEnd = newline === -1 || newline >= limit ? limit : newline;
			let line = source.slice(lineStart, lineEnd);
			if (!quoted && lineEnd < limit && endsInContinuation(source, lineStart, lineEnd)) {
				const pieces = [];
				let physicalStart = lineStart;
				while (lineEnd < limit && endsInContinuation(source, physicalStart, lineEnd)) {
					pieces.push(source.slice(physicalStart, lineEnd - 1));
					physicalStart = lineEnd + 1;
					newline = source.indexOf("\n", physicalStart);
					lineEnd = newline === -1 || newline >= limit ? limit : newline;
				}
				pieces.push(source.slice(physicalStart, lineEnd));
				line = pieces.join("");
			}
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (stripTabs) line = stripLeadingTabs(line);
			if (line === delimiter) {
				bodies.push({
					start: bodyStart,
					end: lineStart,
					terminated: true
				});
				position = lineEnd === limit ? limit : lineEnd + 1;
				found = true;
				break;
			}
			lineStart = lineEnd === limit ? limit : lineEnd + 1;
		}
		if (!found) {
			bodies.push({
				start: bodyStart,
				end: limit,
				terminated: false
			});
			position = limit;
		}
	}
	return {
		next: position,
		bodies
	};
};
// ../node_modules/.pnpm/@effected+shell@0.3.3_effect@4.1.7/node_modules/@effected/shell/internal/nested.js
/** A bare `(` inside a body: ends at `)`. */
const GROUP = 1;
const DQUOTE = 3;
const SQUOTE = 4;
const ANSIC = 5;
/** A bare `(` inside arithmetic: ends at `)`. */
const ARITH_PAREN = 9;
/**
* A `'…'` run opened inside an expansion context: a `${…}` body, arithmetic
* (`$((…))`, `((…))`, `$[…]`) or a bracket subscript. It ends at the next
* `'`, like `SQUOTE`, because bash honours the quote while it looks for the
* closer. What it holds is another matter: inside `"${x:-'…'}"`, a heredoc's
* `${…}`, any arithmetic and an indexed array's subscript, bash keeps the
* quote characters and still expands the text between them, so
* `echo "${x:-'$(cmd)'}"` runs `cmd`. Whether it does depends on the quoting
* around the `${`, on the operator (`${x//a/'$(cmd)'}` runs nothing) and on
* whether the array is associative, none of which a skip scan can know.
* Nor can it know what the run joins: bash removes the quotes and reads the
* text again, so a `$` in the run opens a substitution with whatever follows
* it, the next run included (`x=(['$'(cmd)]=1)` runs `cmd`). So a run
* holding any `$` or backtick (`holdsDollarOrBacktick`) is recorded in
* `NestedScan.quoted`, which the lexer reports as
* `QuotedSubstitutionInExpansion`: fail closed, never skipped. The same goes
* for every other way a `$` or backtick reaches such a frame quoted: a
* `"…"` run directly inside it holding a literal `$` (`"$"`, `"a$"`, but not
* the `$` of `"$HOME"`) or an escaped `\$` or `` \` ``, and an escaped `\$` or
* `` \` `` in the frame itself (`x=([\$\(cmd\)]=1)`, `"${x:-"$"(cmd)}"` both
* run `cmd`), and a bare `$` before an escaped `(` or backtick, which
* removing the backslash turns into `$(` (`x=([$\(cmd\)]=1)` runs `cmd`).
* A substitution part is not placed for it, because bash reads the run
* twice, once as a quote to match the closer and once as expansion text, and
* the two readings need not agree on where a `$(…)` ends.
*
* Honouring the quote to find the closer is bash's default mode only. In
* POSIX mode (`set -o posix`, or an inherited `POSIXLY_CORRECT`) a `'` inside
* a double-quoted `${…}` is an ordinary character, so `}` in
* `echo "${x:-'}"; cmd; echo "'}"` closes the expansion early and `cmd` runs,
* where the default mode runs nothing. The two readings differ only when the
* POSIX reading of the run's text is unbalanced (`posixReadingDiffers`): a
* `}` or `]` it takes as a closer, or a `"`, `${` or `$[` left open. Such a run
* inside an expansion frame that sits in double quotes (or a heredoc body,
* which over-reports, since a heredoc body ends at its delimiter line in
* either mode) is recorded in `NestedScan.closers`, which the lexer reports
* as `QuotedCloserInExpansion`. A run holding a `$(` or a backtick is already
* in `quoted`. Arithmetic and unquoted `${…}` honour the quote in both modes
* (checked under bash 5.3), but a frame inherits double quotes from the `"`
* around it, so a run in `"$(( ${x:-'}'} ))"` is still reported.
*/
const EXPANSION_SQUOTE = 11;
/**
* A `$'…'` run opened inside an expansion context: see `EXPANSION_SQUOTE`.
* bash decodes its escapes first and expands the decoded text, so
* `echo "${x:-$'\x24(cmd)'}"` runs `cmd`, and a decoded `$` or `(` joins the
* text beside it, inside the run (`$'$\x28cmd)'`) or after it
* (`$'\x24'(cmd)`, `$'$'(cmd)`, `$'$'"(cmd)"`). Such a run is checked raw
* and decoded (`ansiCRunHoldsOpener`): a `$` or a backtick anywhere in its
* decoded text records it, whatever follows. A `'…'` run is never decoded
* (`"${x:-'\x24(cmd)'}"` runs nothing).
*/
const EXPANSION_ANSIC = 12;
/** The frame's kind. */
const F_KIND = 0;
/** Where the frame's opener starts. */
const F_START = 1;
/** Where the frame's body starts. */
const F_OPEN = 2;
/** The index into `entries` the frame records into, or -1. */
const F_RECORD = 3;
/** 1 when the frame raised `substDepth` (only real substitution frames do). */
const F_COUNTED = 4;
/**
* 1 when the frame sits in double quotes: a `"` frame does, command text does
* not, and an expansion or quoted-run frame inherits it.
*/
const F_QUOTED = 5;
/**
* For a `"…"` frame directly inside an expansion frame: 1 once it has met a
* literal `$`, an escaped `$` or an escaped backtick, 0 until then. -1 for
* every other frame.
*/
const F_LITERAL = 6;
const FRAME = 7;
/** What opened it: one of the `O_*` codes. */
const E_OPENING = 0;
/** 1 when a command substitution's opener sat in double quotes. */
const E_IN_DOUBLE_QUOTES = 1;
/** Where its opener starts. */
const E_START = 2;
/** Where its body starts. */
const E_BODY_START = 3;
/** Where its closer ends, or -1 while it is open. */
const E_END = 4;
/** 1 for an `ARITH_SUBST` entry that closed as arithmetic: not a substitution. */
const E_ARITHMETIC = 5;
const ENTRY = 6;
/** `$(`, or `$((` read as one. */
const O_DOLLAR = 0;
/** A backtick. */
const O_BACKTICK = 1;
/** `<(`. */
const O_PROCESS_IN = 2;
/** `>(`. */
const O_PROCESS_OUT = 3;
/** Whether `kind` is a frame inside which a quoted run is still expanded. */
const expandsQuotes = (kind) => kind === 2 || kind === 7 || kind === 8 || kind === ARITH_PAREN || kind === 10;
/**
* Whether `source[from, to)` holds a `$` or a backtick at all. Inside a frame
* bash reads again after quote removal, a quoted or escaped `$` joins
* whatever follows it, the next run included, so any one of them may open a
* substitution. One pass, no lookahead past `to`.
*
* @internal
*/
const holdsDollarOrBacktick = (source, from, to) => {
	for (let i = from; i < to; i += 1) {
		const c = source[i];
		if (c === "$" || c === "`") return true;
	}
	return false;
};
/**
* Whether the body `source[from, to)` of a `$'…'` run, as bash expands it,
* may open a command substitution: its decoded text holds a `$` or a
* backtick anywhere. A `$` may open one with what follows it, inside the run
* or after its closing quote, and a decoded `(` opens nothing without a `$`
* before it, which this check or the neighbouring run's catches. One decode,
* bounded by the run.
*
* @internal
*/
const ansiCRunHoldsOpener = (source, from, to) => {
	const { value } = decodeAnsiC(source, from, to);
	return value.includes("$") || value.includes("`");
};
const isNameOrDigit = (c) => c !== void 0 && (c >= "a" && c <= "z" || c >= "A" && c <= "Z" || c >= "0" && c <= "9" || c === "_");
/**
* Whether the `$` at `at`, inside double quotes, is a literal character
* rather than the start of an expansion: what follows it is no name, digit,
* special parameter or `(`, `{`, `[` (`"$"`, `"a$ b"`, `"$'"`). The caller
* steps over `$$` itself, so `$` is not in the special set.
*/
const isLiteralDollar = (source, at, limit) => {
	const next = skipContinuations(source, at + 1, limit);
	const c = next < limit ? source[next] : void 0;
	return c === void 0 || !(isNameOrDigit(c) || "@*#?!-({[".includes(c));
};
/**
* Whether POSIX-mode bash, which takes a `'` inside a double-quoted expansion
* for an ordinary character, reads the run text `source[from, to)` as anything
* other than balanced: a `}` or `]` it would take as the enclosing closer, or
* a `"`, `${` or `$[` still open at `to`. A balanced text (`'${y:-v}'`,
* `'""'`, `'\}'`) leaves both readings on the same closer. One pass, its
* stack bounded by the run, no lookahead past `to`.
*
* @internal
*/
const posixReadingDiffers = (source, from, to) => {
	const open = [];
	for (let i = from; i < to; i += 1) {
		const c = source[i];
		const top = open[open.length - 1];
		if (c === "\\") i += 1;
		else if (c === "\"") {
			if (top === "\"") open.pop();
			else open.push("\"");
		} else if (c === "}" || c === "]") {
			if (top === c) open.pop();
			else if (top !== "\"") return true;
		} else if (c === "$") {
			const next = skipContinuations(source, i + 1, to);
			if (next < to && (source[next] === "{" || source[next] === "[")) {
				open.push(source[next] === "{" ? "}" : "]");
				i = next;
			}
		}
	}
	return open.length > 0;
};
/**
* The text bash runs for a backtick body `source[from, to)`: a backslash
* before `$`, a backtick or a backslash is removed, and inside double quotes
* so is one before `"`. Every other backslash stays.
*
* @internal
*/
const backtickBody = (source, from, to, inDoubleQuotes) => {
	let out = "";
	let run = from;
	let i = from;
	while (i < to) {
		if (source[i] !== "\\" || i + 1 >= to) {
			i += 1;
			continue;
		}
		const next = source[i + 1];
		if (next === "$" || next === "`" || next === "\\" || inDoubleQuotes && next === "\"") {
			out += source.slice(run, i) + next;
			i += 2;
			run = i;
		} else i += 2;
	}
	return out + source.slice(run, to);
};
const isNameStart$1 = (c) => c !== void 0 && (c >= "a" && c <= "z" || c >= "A" && c <= "Z" || c === "_");
const isNameChar$1 = (c) => isNameStart$1(c) || c !== void 0 && c >= "0" && c <= "9";
/**
* Whether `i` starts a word of command text: the comment rule's word start. A
* backslash-newline before `i` is not there as far as bash is concerned, so
* `a\⏎#b` is one word, while the newline of `\\⏎` is a real one.
*/
const isCommentStart = (source, i, bodyStart) => {
	let at = i;
	for (;;) {
		if (at === bodyStart) return true;
		if (source[at - 1] !== "\n") break;
		let backslashes = 0;
		for (let k = at - 2; k >= bodyStart && source[k] === "\\"; k -= 1) backslashes += 1;
		if (backslashes % 2 === 0) return true;
		at -= 2;
	}
	const prev = source[at - 1];
	return prev === " " || prev === "	" || prev === ";" || prev === "&" || prev === "|" || prev === "(" || prev === ")";
};
/** How many frames and entries a fresh buffer holds. */
const INITIAL = 16;
let spareFrames;
let spareEntries;
/** `buffer` to keep for the next scan, which used `count` records of `fields` int32s, or `undefined` to let it go. */
const spare = (buffer, count, fields) => buffer.length > fields * INITIAL && count * fields * 4 < buffer.length ? void 0 : buffer;
/**
* Scan from `start` (just past the opener) to the matching closer.
*
* @remarks
* Inside a `$(…)` body: single, double and ANSI-C quotes, backslash escapes,
* nested `$(`, `${`, `$((`, `((`, `<(`, `>(`, backticks and bare
* parentheses, `#` comments at a word start, and heredocs (`<<` / `<<-`,
* whose bodies are skipped at the next newline so an apostrophe or a `)`
* inside one closes nothing). Inside `${…}`: quotes, escapes and nested
* substitutions; a lone `{` does not nest. Inside a backtick body: only
* backslash escapes, since the first unescaped backtick closes it. Inside
* arithmetic: quotes, escapes, substitutions and parentheses, but no heredoc
* and no comment, so `1 << 2` is a shift. A `$[…]` and the subscript of a word
* that starts `NAME[` are bracket spans (`ARITH_BRACKET`), read the same way
* and closed by the matching `]`. bash reads such a subscript as a matched
* pair only in command position; this scanner does not track command
* position, so it reads one at every word start. That only ever stops a `<<`
* from opening a heredoc, which over-reports the lines after it, never hides
* them. A `case` pattern's `)` inside a body closes it early; that is a known
* limit of skipping rather than parsing.
*
* `inDoubleQuotes` says whether the root opener sat inside double quotes or a
* heredoc body, which only an expansion root (`${`, arithmetic) can.
*
* @internal
*/
const scanNested = (source, start, limit, root, inDoubleQuotes = false) => {
	let frames = spareFrames ?? /* @__PURE__ */ new Int32Array(112);
	spareFrames = void 0;
	let depth = 0;
	let deepest = 0;
	const kindAt = (at) => frames[at * FRAME + F_KIND];
	const topKind = () => kindAt(depth - 1);
	const field = (at, offset) => frames[at * FRAME + offset];
	const frame = (kind, at, bodyStart, record, raises, quotedHere, literal) => {
		if ((depth + 1) * FRAME > frames.length) {
			const grown = new Int32Array(frames.length * 2);
			grown.set(frames);
			frames = grown;
		}
		const base = depth * FRAME;
		frames[base + F_KIND] = kind;
		frames[base + F_START] = at;
		frames[base + F_OPEN] = bodyStart;
		frames[base + F_RECORD] = record;
		frames[base + F_COUNTED] = raises ? 1 : 0;
		frames[base + F_QUOTED] = quotedHere ? 1 : 0;
		frames[base + F_LITERAL] = literal;
		depth += 1;
		if (depth > deepest) deepest = depth;
	};
	frame(root, start, start, -1, false, inDoubleQuotes && root !== 0 && root !== 6, -1);
	let entries = spareEntries ?? /* @__PURE__ */ new Int32Array(96);
	spareEntries = void 0;
	let entryCount = 0;
	const quoted = [];
	const closers = [];
	const recordsQuoted = root !== 0 && root !== 6;
	let substDepth = 0;
	let rootArithmetic = root === 7 || root === 8 || root === 10;
	let pending = [];
	let i = start;
	const push = (kind, at, opener, opening = -1, openedInDoubleQuotes = false) => {
		let record = -1;
		let raises = false;
		if (opening !== -1) {
			if (substDepth === 0) {
				if ((entryCount + 1) * ENTRY > entries.length) {
					const grown = new Int32Array(entries.length * 2);
					grown.set(entries);
					entries = grown;
				}
				record = entryCount;
				const base = entryCount * ENTRY;
				entries[base + E_OPENING] = opening;
				entries[base + E_IN_DOUBLE_QUOTES] = openedInDoubleQuotes ? 1 : 0;
				entries[base + E_START] = at;
				entries[base + E_BODY_START] = at + opener;
				entries[base + E_END] = -1;
				entries[base + E_ARITHMETIC] = 0;
				entryCount += 1;
			}
			if (kind !== 7) {
				substDepth += 1;
				raises = true;
			}
		}
		const inherits = field(depth - 1, F_QUOTED) === 1;
		frame(kind, at, at + opener, record, raises, kind === DQUOTE ? true : kind === 0 || kind === GROUP || kind === 6 ? false : inherits, kind === DQUOTE && expandsQuotes(topKind()) ? 0 : -1);
	};
	const pop = (closerEnd) => {
		depth -= 1;
		const kind = kindAt(depth);
		const record = field(depth, F_RECORD);
		const raised = field(depth, F_COUNTED) === 1;
		if (depth === 0) return true;
		if (raised) substDepth -= 1;
		if (record !== -1) {
			entries[record * ENTRY + E_END] = closerEnd;
			if (kind === 7) entries[record * ENTRY + E_ARITHMETIC] = 1;
		}
		return false;
	};
	const singleQuote = () => {
		push(expandsQuotes(topKind()) ? EXPANSION_SQUOTE : SQUOTE, i, 1);
		i += 1;
	};
	const closeQuotedRun = (end) => {
		const at = depth - 1;
		if (!recordsQuoted || substDepth !== 0) return;
		const from = field(at, F_OPEN);
		if (holdsDollarOrBacktick(source, from, end - 1) || kindAt(at) === EXPANSION_ANSIC && ansiCRunHoldsOpener(source, from, end - 1)) quoted.push({
			start: field(at, F_START),
			end
		});
		if (field(at, F_QUOTED) === 1 && posixReadingDiffers(source, from, end - 1)) closers.push({
			start: field(at, F_START),
			end
		});
	};
	const escapeInExpansion = () => {
		const next = source[i + 1];
		if (recordsQuoted && substDepth === 0 && (next === "$" || next === "`")) quoted.push({
			start: i,
			end: i + 2
		});
		i += 2;
	};
	const literalInDoubleQuotes = () => {
		const slot = (depth - 1) * FRAME + F_LITERAL;
		if (frames[slot] === 0) frames[slot] = 1;
	};
	const closeDoubleQuotedRun = (end) => {
		const at = depth - 1;
		if (field(at, F_LITERAL) === 1 && recordsQuoted && substDepth === 0) quoted.push({
			start: field(at, F_START),
			end
		});
	};
	const dollar = (allowAnsiC, inDoubleQuotes) => {
		const open = skipContinuations(source, i + 1, limit);
		const next = open < limit ? source[open] : void 0;
		const opener = open + 1 - i;
		if (next === "(") {
			const inner = skipContinuations(source, open + 1, limit);
			if (inner < limit && source[inner] === "(") {
				push(7, i, opener, O_DOLLAR, inDoubleQuotes);
				i = inner + 1;
			} else {
				push(0, i, opener, O_DOLLAR, inDoubleQuotes);
				i = open + 1;
			}
		} else if (next === "{") {
			push(2, i, opener);
			i = open + 1;
		} else if (next === "[") {
			push(10, i, opener);
			i = open + 1;
		} else if (next === "'" && allowAnsiC) {
			push(expandsQuotes(topKind()) ? EXPANSION_ANSIC : ANSIC, i, opener);
			i = open + 1;
		} else {
			if (next === "\\" && open + 1 < limit && source[open + 1] === "(" && expandsQuotes(topKind()) && recordsQuoted && substDepth === 0) quoted.push({
				start: i,
				end: open + 2
			});
			i += 1;
		}
	};
	const backtick = (inDoubleQuotes) => {
		push(6, i, 1, O_BACKTICK, inDoubleQuotes);
		i += 1;
	};
	const process = () => {
		const c = source[i];
		if (c !== "<" && c !== ">") return false;
		const open = skipContinuations(source, i + 1, limit);
		if (open >= limit || source[open] !== "(") return false;
		push(0, i, open + 1 - i, c === "<" ? O_PROCESS_IN : O_PROCESS_OUT);
		i = open + 1;
		return true;
	};
	while (i < limit) {
		const top = topKind();
		const c = source[i];
		if (top === SQUOTE || top === EXPANSION_SQUOTE) {
			const close = source.indexOf("'", i);
			if (close === -1 || close >= limit) {
				i = limit;
				break;
			}
			i = close + 1;
			if (top === EXPANSION_SQUOTE) closeQuotedRun(i);
			pop(i);
			continue;
		}
		if (top === ANSIC || top === EXPANSION_ANSIC) {
			if (c === "\\") i += 2;
			else if (c === "'") {
				i += 1;
				if (top === EXPANSION_ANSIC) closeQuotedRun(i);
				pop(i);
			} else i += 1;
			continue;
		}
		if (top === 6) {
			if (c === "\\") i += 2;
			else if (c === "`") {
				i += 1;
				if (pop(i)) return finish(i, true, false);
			} else i += 1;
			continue;
		}
		if (top === DQUOTE) {
			if (c === "\\") {
				const next = source[i + 1];
				if (next === "$" || next === "`") literalInDoubleQuotes();
				i += 2;
			} else if (c === "\"") {
				i += 1;
				closeDoubleQuotedRun(i);
				pop(i);
			} else if (c === "$") {
				const next = skipContinuations(source, i + 1, limit);
				if (next < limit && source[next] === "$") i = next + 1;
				else {
					if (isLiteralDollar(source, i, limit)) literalInDoubleQuotes();
					dollar(false, true);
				}
			} else if (c === "`") backtick(true);
			else i += 1;
			continue;
		}
		if (top === 2) {
			if (c === "\\") escapeInExpansion();
			else if (c === "}") {
				i += 1;
				if (pop(i)) return finish(i, true, false);
			} else if (c === "'") singleQuote();
			else if (c === "\"") {
				push(DQUOTE, i, 1);
				i += 1;
			} else if (c === "$") dollar(true, false);
			else if (c === "`") backtick(false);
			else if (!process()) i += 1;
			continue;
		}
		if (top === 10) {
			switch (c) {
				case "\\":
					escapeInExpansion();
					break;
				case "'":
					singleQuote();
					break;
				case "\"":
					push(DQUOTE, i, 1);
					i += 1;
					break;
				case "`":
					backtick(false);
					break;
				case "$":
					dollar(true, false);
					break;
				case "[":
					push(10, i, 1);
					i += 1;
					break;
				case "]":
					i += 1;
					if (pop(i)) return finish(i, true, false);
					break;
				default: i += 1;
			}
			continue;
		}
		if (top === 7 || top === 8 || top === ARITH_PAREN) {
			switch (c) {
				case "\\":
					escapeInExpansion();
					break;
				case "'":
					singleQuote();
					break;
				case "\"":
					push(DQUOTE, i, 1);
					i += 1;
					break;
				case "`":
					backtick(false);
					break;
				case "$":
					dollar(true, false);
					break;
				case "(":
					push(ARITH_PAREN, i, 1);
					i += 1;
					break;
				case ")":
					if (top === ARITH_PAREN) {
						i += 1;
						pop(i);
					} else if (i + 1 < limit && source[i + 1] === ")") {
						i += 2;
						if (pop(i)) return finish(i, true, false);
					} else if (depth === 1 && top === 8) return finish(i + 1, false, true);
					else {
						frames[(depth - 1) * FRAME + F_KIND] = top === 7 ? 0 : GROUP;
						frames[(depth - 1) * FRAME + F_QUOTED] = 0;
						if (depth === 1) rootArithmetic = false;
						i += 1;
					}
					break;
				default: i += 1;
			}
			continue;
		}
		switch (c) {
			case ")":
				i += 1;
				if (pop(i)) return finish(i, true, false);
				break;
			case "(": {
				const second = skipContinuations(source, i + 1, limit);
				if (second < limit && source[second] === "(") {
					push(8, i, second + 1 - i);
					i = second + 1;
				} else {
					push(GROUP, i, 1);
					i += 1;
				}
				break;
			}
			case "'":
				push(SQUOTE, i, 1);
				i += 1;
				break;
			case "\"":
				push(DQUOTE, i, 1);
				i += 1;
				break;
			case "`":
				backtick(false);
				break;
			case "\\":
				i += 2;
				break;
			case "$":
				dollar(true, false);
				break;
			case "#":
				if (isCommentStart(source, i, field(depth - 1, F_OPEN))) {
					const newline = source.indexOf("\n", i);
					i = newline === -1 || newline >= limit ? limit : newline;
				} else i += 1;
				break;
			case ">":
				if (!process()) i += 1;
				break;
			case "<": {
				if (process()) break;
				const second = skipContinuations(source, i + 1, limit);
				if (second >= limit || source[second] !== "<") {
					i += 1;
					break;
				}
				const third = skipContinuations(source, second + 1, limit);
				if (third < limit && source[third] === "<") {
					i = third + 1;
					break;
				}
				const stripTabs = third < limit && source[third] === "-";
				let j = stripTabs ? third + 1 : third;
				for (;;) if (j < limit && (source[j] === " " || source[j] === "	")) j += 1;
				else if (j + 1 < limit && source[j] === "\\" && source[j + 1] === "\n") j += 2;
				else break;
				const word = readHeredocDelimiter(source, j, limit);
				if (word === void 0 || word.opaque) {
					i = j;
					break;
				}
				pending.push({
					delimiter: word.delimiter,
					stripTabs,
					quoted: word.quoted
				});
				i = word.end;
				break;
			}
			case "\n":
				i += 1;
				if (pending.length > 0) {
					i = consumeHeredocBodies(source, i, limit, pending).next;
					pending = [];
				}
				break;
			default: if (isNameStart$1(c) && isCommentStart(source, i, field(depth - 1, F_OPEN))) {
				let j = skipContinuations(source, i + 1, limit);
				while (j < limit && isNameChar$1(source[j])) j = skipContinuations(source, j + 1, limit);
				if (j < limit && source[j] === "[") {
					push(10, j, 1);
					i = j + 1;
				} else i = j;
			} else i += 1;
		}
	}
	return finish(limit, false, false);
	function finish(end, terminated, demoted) {
		const complete = [];
		for (let base = 0; base < entryCount * ENTRY; base += ENTRY) {
			const entryEnd = entries[base + E_END];
			if (entryEnd === -1 || entries[base + E_ARITHMETIC] === 1) continue;
			const entryStart = entries[base + E_START];
			const bodyStart = entries[base + E_BODY_START];
			const bodyEnd = entryEnd - 1;
			const opening = entries[base + E_OPENING];
			if (opening === O_PROCESS_IN || opening === O_PROCESS_OUT) complete.push({
				kind: "processSubstitution",
				direction: opening === O_PROCESS_IN ? "<" : ">",
				start: entryStart,
				end: entryEnd,
				bodyStart,
				bodyEnd
			});
			else complete.push({
				kind: "commandSubstitution",
				style: opening === O_BACKTICK ? "backtick" : "dollar",
				start: entryStart,
				end: entryEnd,
				bodyStart,
				bodyEnd,
				body: opening === O_BACKTICK ? backtickBody(source, bodyStart, bodyEnd, entries[base + E_IN_DOUBLE_QUOTES] === 1) : source.slice(bodyStart, bodyEnd)
			});
		}
		spareFrames = spare(frames, deepest, FRAME);
		spareEntries = spare(entries, entryCount, ENTRY);
		const keepsQuoted = root === 2 || rootArithmetic && !demoted;
		return {
			end: Math.min(end, limit),
			terminated,
			arithmetic: rootArithmetic && !demoted,
			demoted,
			substitutions: complete,
			quoted: keepsQuoted ? quoted : [],
			closers: keepsQuoted ? closers : []
		};
	}
};
// ../node_modules/.pnpm/@effected+shell@0.3.3_effect@4.1.7/node_modules/@effected/shell/internal/lexer.js
/** Lexing a word in command position or as an argument. */
const NORMAL = 0;
/** Lexing the value of an assignment: no glob or brace expansion, tilde after `:`. */
const ASSIGNMENT_VALUE = 1;
const isNameStart = (c) => c !== void 0 && (c >= "a" && c <= "z" || c >= "A" && c <= "Z" || c === "_");
const isNameChar = (c) => isNameStart(c) || c !== void 0 && c >= "0" && c <= "9";
const isDigit = (c) => c !== void 0 && c >= "0" && c <= "9";
const isSpecialParameter = (c) => c === "*" || c === "@" || c === "#" || c === "?" || c === "-" || c === "$" || c === "!";
/**
* The most diagnostics one parse records. Past it a single
* `DiagnosticLimitReached` is added and the rest are dropped, so a megabyte
* of `;;` costs one array of bounded size, while a script with any problem
* still carries a diagnostic.
*/
const MAX_DIAGNOSTICS = 1e3;
/**
* Words that keep command position, from bash's `reserved_word_acceptable`.
* `time` joins them here; `-p` and `--` after it are `FOLLOWS_TIME` states.
*/
const PRECEDES_ASSIGNMENT = /* @__PURE__ */ new Set([...SHELL_RESERVED_WORDS, "time"]);
/**
* Command words after which bash reads `NAME=(` as a compound assignment
* (`parse.y` sets `PST_ASSIGNOK` for an `ASSIGNMENT_BUILTIN`, `eval` and
* `let`). Recognized only when written bare: `\declare x=(1)` and
* `"declare" x=(1)` are syntax errors under bash 5.3.
*/
const ASSIGNMENT_BUILTINS = /* @__PURE__ */ new Set([
	"declare",
	"typeset",
	"local",
	"export",
	"readonly",
	"alias",
	"eval",
	"let"
]);
/**
* Whether `text`, a word with its backslash-newlines removed, is the head of
* an assignment as bash's `token_is_assignment` reads one outside command
* position: `NAME=` or `NAME+=`, or `NAME[…]=` / `NAME[…]+=` whose `[`
* matches its `]` with nesting, quotes and escapes honoured (`y["]"]=` is
* one). A shape it does not recognize is no assignment, which only splits
* the array off as a subshell.
*/
const assignsArray = (text) => {
	let i = 0;
	if (!isNameStart(text[i])) return false;
	while (isNameChar(text[i])) i += 1;
	if (text[i] === "[") {
		let depth = 0;
		for (; i < text.length; i += 1) {
			const c = text[i];
			if (c === "\\") i += 1;
			else if (c === "'") {
				const close = text.indexOf("'", i + 1);
				if (close === -1) return false;
				i = close;
			} else if (c === "\"") {
				i += 1;
				while (i < text.length && text[i] !== "\"") i += text[i] === "\\" ? 2 : 1;
				if (i >= text.length) return false;
			} else if (c === "[") depth += 1;
			else if (c === "]") {
				depth -= 1;
				if (depth === 0) break;
			}
		}
		if (depth !== 0) return false;
		i += 1;
	}
	const operator = text.slice(i);
	return operator === "=" || operator === "+=";
};
/** What the previous word of the segment means for the next one's position. */
const FOLLOWS_NOTHING = 0;
/** After `time`: `-p` and `--` keep command position (TIMEOPT, TIMEIGN). */
const FOLLOWS_TIME = 1;
/** After `time -p`: `--` keeps command position (TIMEIGN). */
const FOLLOWS_TIME_OPTION = 2;
/** After `function` or `coproc`: bash re-arms command position past the next word. */
const FOLLOWS_NAMER = 3;
/** After `for` or `select`: the next word is the name. */
const FOLLOWS_LOOP = 4;
/** After `for NAME` or `((…))`: a reserved word (`do`, `then`, `{`) re-arms command position. */
const FOLLOWS_CLOSED = 5;
/** Inside `[[ … ]]`: `]]` re-arms command position. */
const FOLLOWS_CONDITIONAL = 6;
/** A raw word's text when it is one bare, unescaped part, the only form of a reserved word. */
const keywordOf = (source, word) => {
	const [only, ...rest] = word.parts;
	if (only === void 0 || rest.length > 0 || only.kind !== "bare") return void 0;
	return only.value === removeContinuations(source.slice(only.start, only.end)) ? only.value : void 0;
};
/** Push every command and process substitution directly inside `part`. */
const collectSubstitutions = (part, out) => {
	switch (part.kind) {
		case "commandSubstitution":
		case "processSubstitution":
			out.push(part);
			break;
		case "variable":
		case "arithmetic":
		case "brace":
		case "opaque":
			for (const inner of part.substitutions) out.push(inner);
			break;
		case "doubleQuoted": for (const expansion of part.expansions) if (expansion.kind === "commandSubstitution") out.push(expansion);
		else for (const inner of expansion.substitutions) out.push(inner);
	}
};
const NO_SUBSTITUTIONS = [];
const isTildeUserChar = (c) => isNameChar(c) || c === "." || c === "-";
/**
* The value of an unquoted run `source[from, to)`: a backslash escapes the
* next character, and a backslash-newline disappears. A backslash before a
* CRLF escapes the CR: the LF still ends the command, as in bash.
*
* @internal
*/
const bareValue = (source, from, to) => {
	let value = "";
	let run = from;
	let i = from;
	while (i < to) {
		if (source[i] !== "\\") {
			i += 1;
			continue;
		}
		value += source.slice(run, i);
		if (i + 1 >= to) {
			value += "\\";
			i += 1;
		} else if (source[i + 1] === "\n") i += 2;
		else {
			value += source[i + 1];
			i += 2;
		}
		run = i;
	}
	return value + source.slice(run, to);
};
/**
* Lex a whole script.
*
* @internal
*/
const lex = (source) => new Lexer(source).run();
/** Brace-expansion events recorded while lexing a word's unquoted text. */
const BRACE_OPEN = 0;
const BRACE_SEPARATOR = 1;
const BRACE_CLOSE = 2;
var Lexer = class {
	source;
	length;
	segments = [];
	comments = [];
	diagnostics = [];
	pending = [];
	current = void 0;
	awaiting = void 0;
	depth = 0;
	bracketFailUntil = -1;
	arithmeticFailUntil = -1;
	heredocOffUntil = -1;
	diagnosticsDropped = false;
	follows = FOLLOWS_NOTHING;
	constructor(source) {
		this.source = source;
		this.length = source.length;
	}
	run() {
		const source = this.source;
		const n = this.length;
		let i = 0;
		while (i < n) {
			const c = source[i];
			const after = skipContinuations(source, i + 1);
			const next = source[after];
			if (c === " " || c === "	") {
				i += 1;
				continue;
			}
			if (c === "\\" && source[i + 1] === "\n") {
				i += 2;
				continue;
			}
			if (c === "\n" || c === "\r" && source[i + 1] === "\n") {
				const width = c === "\n" ? 1 : 2;
				this.control("newline", i, width);
				i += width;
				if (this.pending.length > 0) i = this.consumeHeredocs(i);
				continue;
			}
			if (c === "#") {
				const newline = source.indexOf("\n", i);
				let end = newline === -1 ? n : newline;
				if (newline !== -1 && source[end - 1] === "\r") end -= 1;
				this.comments.push({
					start: i,
					end
				});
				i = end;
				continue;
			}
			if (c === "&") {
				if (next === "&") {
					this.control("&&", i, after + 1 - i);
					i = after + 1;
				} else if (next === ">") i = this.redirection(i, i, void 0);
				else {
					this.control("&", i, 1);
					i += 1;
				}
				continue;
			}
			if (c === "|") {
				if (next === "|") {
					this.control("||", i, after + 1 - i);
					i = after + 1;
				} else if (next === "&") {
					this.control("|&", i, after + 1 - i);
					i = after + 1;
				} else {
					this.control("|", i, 1);
					i += 1;
				}
				continue;
			}
			if (c === ";") {
				if (next === ";") {
					const third = skipContinuations(source, after + 1);
					if (source[third] === "&") {
						this.control(";;&", i, third + 1 - i);
						i = third + 1;
					} else {
						this.control(";;", i, after + 1 - i);
						i = after + 1;
					}
				} else if (next === "&") {
					this.control(";&", i, after + 1 - i);
					i = after + 1;
				} else {
					this.control(";", i, 1);
					i += 1;
				}
				continue;
			}
			if (c === "(" && next === "(" && i >= this.arithmeticFailUntil) {
				const end = this.arithmeticCommand(i, after + 1);
				if (end !== -1) {
					i = end;
					continue;
				}
			}
			if (c === "(" || c === ")") {
				this.group(c === "(" ? 1 : -1);
				i += 1;
				continue;
			}
			if ((c === "<" || c === ">") && next !== "(") {
				i = this.redirection(i, i, void 0);
				continue;
			}
			if (isDigit(c)) {
				let j = after;
				while (j < n && isDigit(source[j])) j = skipContinuations(source, j + 1);
				const op = source[j];
				const digits = removeContinuations(source.slice(i, j));
				if (digits.length <= 9 && (op === "<" || op === ">") && source[skipContinuations(source, j + 1)] !== "(") {
					i = this.redirection(j, i, Number(digits));
					continue;
				}
			}
			i = this.word(i);
		}
		if (this.current !== void 0) this.segments.push(this.current);
		this.current = void 0;
		for (const heredoc of this.pending) {
			heredoc.start = n;
			heredoc.end = n;
			this.diagnose("UnterminatedHeredoc", heredoc.operatorStart, heredoc.operatorEnd - heredoc.operatorStart);
		}
		this.pending = [];
		return {
			segments: this.segments,
			comments: this.comments,
			diagnostics: this.diagnostics
		};
	}
	segment(at) {
		if (this.current === void 0) {
			this.current = {
				start: at,
				end: at,
				groupDepth: this.depth,
				commandPosition: true,
				compoundAssignment: false,
				words: [],
				assignments: [],
				redirections: [],
				operator: void 0
			};
			this.awaiting = void 0;
			this.follows = FOLLOWS_NOTHING;
		}
		return this.current;
	}
	control(operator, at, width) {
		if (this.current !== void 0) {
			this.current.operator = operator;
			this.segments.push(this.current);
			this.current = void 0;
			this.awaiting = void 0;
		} else if (this.awaiting !== void 0) {
			this.awaiting.operator = operator;
			this.awaiting = void 0;
		} else if (operator !== "newline") this.diagnose("EmptyCommand", at, width);
	}
	group(delta) {
		if (this.current !== void 0) {
			this.segments.push(this.current);
			this.awaiting = this.current;
			this.current = void 0;
		}
		this.depth = Math.max(0, this.depth + delta);
	}
	diagnose(code, offset, length) {
		if (this.diagnostics.length < MAX_DIAGNOSTICS) this.diagnostics.push({
			code,
			offset,
			length
		});
		else if (!this.diagnosticsDropped) {
			this.diagnosticsDropped = true;
			this.diagnostics.push({
				code: "DiagnosticLimitReached",
				offset,
				length: 0
			});
		}
	}
	/**
	* `scanNested`, reporting every quoted run it found that bash may expand
	* anyway (`QuotedSubstitutionInExpansion`), and every one POSIX-mode bash
	* would read as syntax (`QuotedCloserInExpansion`). Every scan the lexer
	* keeps goes through here; a demoted arithmetic root reports none.
	* `inDoubleQuotes` is whether the opener sat in double quotes or a heredoc
	* body.
	*/
	nested(from, limit, root, inDoubleQuotes = false) {
		const scan = scanNested(this.source, from, limit, root, inDoubleQuotes);
		this.quotedRuns(scan);
		return scan;
	}
	quotedRuns(scan) {
		for (const run of scan.quoted) this.diagnose("QuotedSubstitutionInExpansion", run.start, run.end - run.start);
		for (const run of scan.closers) this.diagnose("QuotedCloserInExpansion", run.start, run.end - run.start);
	}
	/**
	* Try the `((` at `at`, whose body starts at `bodyStart`, as an arithmetic
	* command. Returns the offset after it, or -1 when it is two subshells
	* (`((cmd) )`), which the caller then lexes as groups. An unterminated one
	* runs to the end of the input.
	*/
	arithmeticCommand(at, bodyStart) {
		const n = this.length;
		const scan = this.nested(bodyStart, n, 8);
		if (scan.demoted) {
			this.arithmeticFailUntil = scan.end;
			this.heredocOffUntil = Math.max(this.heredocOffUntil, scan.end);
			return -1;
		}
		const segment = this.segment(at);
		let word;
		if (!scan.terminated) {
			this.diagnose("UnterminatedArithmetic", at, n - at);
			word = {
				start: at,
				end: n,
				parts: [{
					kind: "opaque",
					start: at,
					end: n,
					substitutions: scan.substitutions
				}]
			};
		} else {
			const part = {
				kind: "arithmetic",
				command: true,
				start: at,
				end: scan.end,
				bodyStart,
				bodyEnd: scan.end - 2,
				substitutions: scan.substitutions
			};
			word = {
				start: at,
				end: scan.end,
				parts: [part]
			};
		}
		segment.words.push(word);
		segment.commandPosition = false;
		this.follows = FOLLOWS_CLOSED;
		segment.end = word.end;
		return word.end;
	}
	word(at) {
		const segment = this.segment(at);
		const source = this.source;
		if (segment.commandPosition && isNameStart(source[at])) {
			let j = skipContinuations(source, at + 1);
			while (isNameChar(source[j])) j = skipContinuations(source, j + 1);
			if (source[j] === "[") return this.subscriptedWord(segment, at, j);
			const equals = this.assignmentOperator(j);
			if (equals !== -1) {
				const name = removeContinuations(source.slice(at, j));
				return this.assignment(segment, at, name, source[j] === "+", equals, NO_SUBSTITUTIONS);
			}
		}
		let word = this.lexWord(at, NORMAL);
		if (segment.compoundAssignment && source[word.end] === "(" && assignsArray(removeContinuations(source.slice(at, word.end)))) word = this.withArrayValue(word);
		segment.words.push(word);
		this.position(segment, word);
		segment.end = word.end;
		return word.end;
	}
	/** The offset past the `=` or `+=` at `at`, or -1. */
	assignmentOperator(at) {
		const source = this.source;
		if (source[at] === "=") return at + 1;
		if (source[at] !== "+") return -1;
		const equals = skipContinuations(source, at + 1);
		return source[equals] === "=" ? equals + 1 : -1;
	}
	assignment(segment, at, name, append, valueStart, subscript) {
		const value = this.lexWord(skipContinuations(this.source, valueStart), ASSIGNMENT_VALUE);
		segment.assignments.push({
			start: at,
			end: value.end,
			name,
			append,
			value,
			subscript
		});
		this.follows = FOLLOWS_NOTHING;
		segment.end = value.end;
		return value.end;
	}
	/**
	* Update command position past a word, by bash's
	* `reserved_word_acceptable`. Over-arming is safe: it only stops a `<<` from
	* opening a heredoc, which reports the lines after it rather than hiding them.
	*/
	position(segment, word) {
		const text = keywordOf(this.source, word);
		const armed = segment.commandPosition;
		const follows = this.follows;
		this.follows = FOLLOWS_NOTHING;
		const reserved = text !== void 0 && PRECEDES_ASSIGNMENT.has(text);
		if (follows === FOLLOWS_CONDITIONAL) {
			segment.commandPosition = text === "]]";
			if (text !== "]]") this.follows = FOLLOWS_CONDITIONAL;
			return;
		}
		if (follows === FOLLOWS_LOOP) {
			segment.commandPosition = false;
			this.follows = FOLLOWS_CLOSED;
			return;
		}
		if (follows === FOLLOWS_CLOSED && reserved) {
			segment.commandPosition = true;
			return;
		}
		if ((follows === FOLLOWS_TIME || follows === FOLLOWS_TIME_OPTION) && text === "--") return;
		if (follows === FOLLOWS_TIME && text === "-p") {
			this.follows = FOLLOWS_TIME_OPTION;
			return;
		}
		if (follows === FOLLOWS_NAMER && !reserved) {
			segment.commandPosition = true;
			return;
		}
		if (armed && !reserved && text !== void 0 && ASSIGNMENT_BUILTINS.has(text)) segment.compoundAssignment = true;
		if (armed && text === "time") this.follows = FOLLOWS_TIME;
		else if (armed && (text === "function" || text === "coproc")) this.follows = FOLLOWS_NAMER;
		else if (armed && (text === "for" || text === "select")) this.follows = FOLLOWS_LOOP;
		else if (armed && text === "[[") this.follows = FOLLOWS_CONDITIONAL;
		segment.commandPosition = armed && reserved;
	}
	/**
	* A command-position word starting `NAME[`, whose subscript opens at `open`.
	* The subscript is scanned as a bracket span; then an `=` or `+=` makes the
	* word an assignment, with any substitutions in the subscript on it, and
	* otherwise it is a word with the subscript as one `opaque` part. An
	* unterminated subscript runs to the end of the input, as bash reads it.
	*/
	subscriptedWord(segment, at, open) {
		const source = this.source;
		const n = this.length;
		const scan = this.nested(open + 1, n, 10);
		if (!scan.terminated) {
			this.diagnose("UnterminatedSubscript", at, n - at);
			const word = {
				start: at,
				end: n,
				parts: [{
					kind: "opaque",
					start: at,
					end: n,
					substitutions: scan.substitutions
				}]
			};
			segment.words.push(word);
			segment.commandPosition = false;
			segment.end = n;
			return n;
		}
		const close = scan.end;
		const operator = skipContinuations(source, close);
		const equals = this.assignmentOperator(operator);
		if (equals !== -1) {
			const name = removeContinuations(source.slice(at, close));
			return this.assignment(segment, at, name, source[operator] === "+", equals, scan.substitutions);
		}
		const word = this.lexWord(at, NORMAL, {
			start: open,
			end: close,
			substitutions: scan.substitutions
		});
		segment.words.push(word);
		this.position(segment, word);
		segment.end = word.end;
		return word.end;
	}
	/**
	* An assignment builtin's argument `word`, which stops at the `(` of an
	* array value (`declare -a x=(…)`), extended over the array and, when its
	* `)` closed it, the rest of the token: bash reads on after the `)`, so
	* `declare x=(a)#` holds no comment.
	*/
	withArrayValue(word) {
		const value = this.arrayValue(word.end);
		const parts = [...word.parts, value.part];
		if (!value.closed) return {
			start: word.start,
			end: value.part.end,
			parts
		};
		const rest = this.lexWord(value.part.end, NORMAL);
		return {
			start: word.start,
			end: rest.end,
			parts: [...parts, ...rest.parts]
		};
	}
	/**
	* Lex one word from `start`. `subscript` is a scanned `[ … ]` span to
	* keep as one `opaque` part. An assignment value starting `(` is an array
	* value, and bash reads on after its `)` into the same token, so
	* `x=(a)#` holds no comment.
	*/
	lexWord(start, mode, subscript) {
		const source = this.source;
		const n = this.length;
		const parts = [];
		const events = [];
		const eventKinds = [];
		let bareStart = -1;
		let colonAt = -2;
		let i = start;
		const flush = (at) => {
			if (bareStart !== -1 && at > bareStart) parts.push({
				kind: "bare",
				start: bareStart,
				end: at,
				value: bareValue(source, bareStart, at)
			});
			bareStart = -1;
		};
		const bare = () => {
			if (bareStart === -1) bareStart = i;
		};
		const arrayAt = mode === ASSIGNMENT_VALUE && source[start] === "(" ? start : -1;
		while (i < n && (i === arrayAt || !this.endsWordHere(i))) {
			const c = source[i];
			if (i === arrayAt) {
				flush(i);
				const value = this.arrayValue(i);
				parts.push(value.part);
				if (!value.closed) return {
					start,
					end: value.part.end,
					parts
				};
				i = value.part.end;
				continue;
			}
			if (subscript !== void 0 && i === subscript.start) {
				flush(i);
				parts.push({
					kind: "opaque",
					...subscript
				});
				i = subscript.end;
				continue;
			}
			if (c === "\\") {
				bare();
				if (i + 1 >= n) i += 1;
				else i += 2;
				continue;
			}
			if (c === "'") {
				flush(i);
				const close = source.indexOf("'", i + 1);
				if (close === -1) {
					this.diagnose("UnterminatedSingleQuote", i, n - i);
					parts.push({
						kind: "opaque",
						start: i,
						end: n,
						substitutions: NO_SUBSTITUTIONS
					});
					i = n;
					break;
				}
				parts.push({
					kind: "singleQuoted",
					start: i,
					end: close + 1,
					value: source.slice(i + 1, close)
				});
				i = close + 1;
				continue;
			}
			if (c === "\"") {
				flush(i);
				const part = this.doubleQuoted(i, i + 1, false);
				parts.push(part);
				i = part.end;
				if (part.kind === "opaque") break;
				continue;
			}
			if (c === "$") {
				const part = this.dollar(i, false, n);
				if (part === void 0) {
					bare();
					i += 1;
					continue;
				}
				flush(i);
				parts.push(part);
				i = part.end;
				if (part.kind === "opaque") break;
				continue;
			}
			if (c === "`") {
				flush(i);
				const part = this.backtick(i, n, false);
				parts.push(part);
				i = part.end;
				if (part.kind === "opaque") break;
				continue;
			}
			if (c === "<" || c === ">") {
				flush(i);
				const bodyStart = skipContinuations(source, i + 1) + 1;
				const scan = this.nested(bodyStart, n, 0);
				if (!scan.terminated) {
					this.diagnose("UnterminatedProcessSubstitution", i, n - i);
					parts.push({
						kind: "opaque",
						start: i,
						end: n,
						substitutions: scan.substitutions
					});
					i = n;
					break;
				}
				parts.push({
					kind: "processSubstitution",
					direction: c,
					start: i,
					end: scan.end,
					bodyStart,
					bodyEnd: scan.end - 1
				});
				i = scan.end;
				continue;
			}
			if (c === "~" && (i === start || mode === ASSIGNMENT_VALUE && colonAt === i - 1)) {
				let j = i + 1;
				if (source[j] === "+" || source[j] === "-") j += 1;
				else while (j < n && isTildeUserChar(source[j])) j += 1;
				if (j >= n || source[j] === "/" || this.endsWordHere(j) || mode === ASSIGNMENT_VALUE && source[j] === ":") {
					flush(i);
					parts.push({
						kind: "tilde",
						start: i,
						end: j,
						user: source.slice(i + 1, j)
					});
					i = j;
					continue;
				}
				bare();
				i += 1;
				continue;
			}
			if (mode === NORMAL && (c === "*" || c === "?")) {
				flush(i);
				this.glob(parts, i, i + 1);
				i += 1;
				continue;
			}
			if (mode === NORMAL && c === "[") {
				const close = this.bracketClose(i);
				if (close !== -1) {
					flush(i);
					this.glob(parts, i, close + 1);
					i = close + 1;
					continue;
				}
				bare();
				i += 1;
				continue;
			}
			if (mode === NORMAL) {
				if (c === "{") {
					events.push(i);
					eventKinds.push(BRACE_OPEN);
				} else if (c === "}") {
					events.push(i);
					eventKinds.push(BRACE_CLOSE);
				} else if (c === "," || c === "." && source[i + 1] === ".") {
					events.push(i);
					eventKinds.push(BRACE_SEPARATOR);
				}
			} else if (c === ":") colonAt = i;
			bare();
			i += 1;
		}
		flush(i);
		const end = i;
		if (events.length === 0) return {
			start,
			end,
			parts
		};
		return {
			start,
			end,
			parts: this.braceExpansions(parts, events, eventKinds)
		};
	}
	/**
	* An array assignment value, `(…)`, from its `(` at `start`: one `opaque`
	* part holding the substitutions of its elements, which are lexed as words
	* so `x=($(cmd))` cannot hide `cmd`. `closed` is whether its `)` ended it.
	*/
	arrayValue(start) {
		const source = this.source;
		const n = this.length;
		const substitutions = [];
		let j = start + 1;
		for (;;) {
			while (j < n) {
				const c = source[j];
				if (c === " " || c === "	" || c === "\n") j += 1;
				else if ((c === "\r" || c === "\\") && source[j + 1] === "\n") j += 2;
				else if (c === "#") {
					const newline = source.indexOf("\n", j);
					j = newline === -1 ? n : newline;
				} else break;
			}
			if (j >= n) {
				this.diagnose("UnterminatedArrayAssignment", start, n - start);
				return {
					part: {
						kind: "opaque",
						start,
						end: n,
						substitutions
					},
					closed: false
				};
			}
			if (source[j] === ")") {
				j += 1;
				return {
					part: {
						kind: "opaque",
						start,
						end: j,
						substitutions
					},
					closed: true
				};
			}
			if (this.endsWordHere(j)) {
				const newline = source.indexOf("\n", j);
				const end = newline === -1 ? n : newline;
				this.diagnose("UnterminatedArrayAssignment", start, end - start);
				return {
					part: {
						kind: "opaque",
						start,
						end,
						substitutions
					},
					closed: false
				};
			}
			const key = source[j] === "[" ? this.arrayKey(j) : void 0;
			if (key === null) return {
				part: {
					kind: "opaque",
					start,
					end: n,
					substitutions
				},
				closed: false
			};
			const element = this.lexWord(j, NORMAL, key);
			for (const part of element.parts) collectSubstitutions(part, substitutions);
			j = element.end;
		}
	}
	/**
	* The `[key]` of an array element whose `[` is at `open`, as a subscript
	* span for `lexWord`, or `null` when it is unclosed. bash reads a `[` that
	* starts an element as a matched pair, so the key runs to its matching `]`
	* across blanks, newlines, `)`, `#` and `;` (`x=([ '$(cmd)' ]=1)` is one
	* element). It evaluates an indexed array's key as arithmetic, where a
	* quoted run still expands, so a key followed by `=` or `+=` reports its
	* quoted runs. An unclosed key is opaque to the end with
	* `UnterminatedSubscript`, as in command position. The scan starts where
	* the element does and the element resumes after it, so each character is
	* read once.
	*/
	arrayKey(open) {
		const n = this.length;
		const scan = scanNested(this.source, open + 1, n, 10);
		if (!scan.terminated) {
			this.diagnose("UnterminatedSubscript", open, n - open);
			return null;
		}
		if (this.assignmentOperator(skipContinuations(this.source, scan.end)) !== -1) this.quotedRuns(scan);
		return {
			start: open,
			end: scan.end,
			substitutions: scan.substitutions
		};
	}
	/** `endsWord`, except that `<(` and `>(` continue a word as a process substitution. */
	endsWordHere(i) {
		const c = this.source[i];
		if ((c === "<" || c === ">") && this.source[skipContinuations(this.source, i + 1)] === "(") return false;
		return endsWord(this.source, i);
	}
	glob(parts, start, end) {
		const last = parts[parts.length - 1];
		if (last !== void 0 && last.kind === "glob" && last.end === start) parts[parts.length - 1] = {
			kind: "glob",
			start: last.start,
			end
		};
		else parts.push({
			kind: "glob",
			start,
			end
		});
	}
	/**
	* The offset of the `]` closing a bracket expression opened at `open`, or
	* -1. A failed search is cached: any later `[` before the failure point
	* would fail at the same point, so a run of `[` is linear, not quadratic.
	*/
	bracketClose(open) {
		if (open < this.bracketFailUntil) return -1;
		const source = this.source;
		const n = this.length;
		let j = open + 1;
		if (source[j] === "!" || source[j] === "^") j += 1;
		if (source[j] === "]") j += 1;
		while (j < n) {
			const c = source[j];
			if (c === "]") return j;
			if (endsWord(source, j) || c === "'" || c === "\"" || c === "\\" || c === "$" || c === "`") break;
			j += 1;
		}
		this.bracketFailUntil = j;
		return -1;
	}
	/**
	* Replace the spans of the word that brace expansion would rewrite with
	* `brace` parts. Braces are matched with a stack over the recorded events,
	* and a pair expands only when a `,` or `..` sits directly inside it.
	* Range boundaries always fall on unquoted characters, so only `bare`
	* parts are ever split.
	*/
	braceExpansions(parts, events, kinds) {
		const stack = [];
		const separated = [];
		const ranges = [];
		for (let k = 0; k < events.length; k += 1) {
			const kind = kinds[k];
			if (kind === BRACE_OPEN) {
				stack.push(events[k]);
				separated.push(false);
			} else if (kind === BRACE_SEPARATOR) {
				if (separated.length > 0) separated[separated.length - 1] = true;
			} else if (stack.length > 0) {
				const open = stack.pop();
				if (separated.pop() === true) ranges.push({
					start: open,
					end: events[k] + 1
				});
			}
		}
		if (ranges.length === 0) return [...parts];
		ranges.sort((a, b) => a.start - b.start);
		const merged = [];
		for (const range of ranges) {
			const last = merged[merged.length - 1];
			if (last !== void 0 && range.start < last.end) last.end = Math.max(last.end, range.end);
			else merged.push({ ...range });
		}
		const out = [];
		let r = 0;
		let emitted = -1;
		let inside = [];
		for (const part of parts) {
			let cursor = part.start;
			while (cursor < part.end) {
				while (r < merged.length && merged[r].end <= cursor) r += 1;
				const range = merged[r];
				if (range === void 0 || range.start >= part.end) {
					out.push(this.slicePart(part, cursor, part.end));
					break;
				}
				if (range.start > cursor) out.push(this.slicePart(part, cursor, range.start));
				if (emitted !== r) {
					inside = [];
					out.push({
						kind: "brace",
						start: range.start,
						end: range.end,
						substitutions: inside
					});
					emitted = r;
				}
				collectSubstitutions(part, inside);
				cursor = range.end;
			}
		}
		return out;
	}
	slicePart(part, from, to) {
		if (from === part.start && to === part.end) return part;
		return {
			kind: "bare",
			start: from,
			end: to,
			value: bareValue(this.source, from, to)
		};
	}
	doubleQuoted(start, contentStart, localized) {
		const content = this.doubleQuotedContent(contentStart, this.length, true, false);
		if (!content.terminated) {
			this.diagnose("UnterminatedDoubleQuote", start, this.length - start);
			const substitutions = [];
			for (const expansion of content.expansions) collectSubstitutions(expansion, substitutions);
			return {
				kind: "opaque",
				start,
				end: this.length,
				substitutions
			};
		}
		return {
			kind: "doubleQuoted",
			start,
			end: content.end,
			value: content.value,
			localized,
			expansions: content.expansions
		};
	}
	/**
	* Lex double-quote context from `i`: `\` escapes `$`, backtick, `\` and
	* newline (and `"` unless this is a heredoc body); `$` and backticks open
	* expansions. `value` keeps each expansion's source text in place.
	*/
	doubleQuotedContent(i, limit, stopAtQuote, heredoc) {
		const source = this.source;
		const expansions = [];
		let value = "";
		let run = i;
		while (i < limit) {
			const c = source[i];
			if (stopAtQuote && c === "\"") return {
				value: value + source.slice(run, i),
				expansions,
				end: i + 1,
				terminated: true
			};
			if (c === "\\") {
				if (i + 1 >= limit) {
					i += 1;
					continue;
				}
				const next = source[i + 1];
				if (next === "\n") {
					value += source.slice(run, i);
					i += 2;
					run = i;
				} else if (next === "$" || next === "`" || next === "\\" || next === "\"" && !heredoc) {
					value += source.slice(run, i) + next;
					i += 2;
					run = i;
				} else i += 2;
				continue;
			}
			if (c === "$" || c === "`") {
				const part = c === "$" ? this.dollar(i, true, limit) : this.backtick(i, limit, !heredoc);
				if (part === void 0) {
					i += 1;
					continue;
				}
				if (part.kind === "opaque") return {
					value: value + source.slice(run, limit),
					expansions,
					end: limit,
					terminated: false
				};
				expansions.push(part);
				i = part.end;
				continue;
			}
			i += 1;
		}
		return {
			value: value + source.slice(run, limit),
			expansions,
			end: limit,
			terminated: !stopAtQuote
		};
	}
	/**
	* Lex what a `$` at `i` introduces, or `undefined` when it is a literal
	* `$`. Inside double quotes `$'…'` and `$"…"` are not special.
	*/
	dollar(i, inDoubleQuotes, limit) {
		const source = this.source;
		const open = skipContinuations(source, i + 1, limit);
		const next = open < limit ? source[open] : void 0;
		if (next === "(") {
			const inner = skipContinuations(source, open + 1, limit);
			const scan = inner < limit && source[inner] === "(" ? this.nested(inner + 1, limit, 7, inDoubleQuotes) : this.nested(open + 1, limit, 0);
			if (!scan.terminated) {
				this.diagnose(scan.arithmetic ? "UnterminatedArithmetic" : "UnterminatedCommandSubstitution", i, limit - i);
				return {
					kind: "opaque",
					start: i,
					end: limit,
					substitutions: scan.substitutions
				};
			}
			if (scan.arithmetic) return {
				kind: "arithmetic",
				command: false,
				start: i,
				end: scan.end,
				bodyStart: inner + 1,
				bodyEnd: scan.end - 2,
				substitutions: scan.substitutions
			};
			return {
				kind: "commandSubstitution",
				style: "dollar",
				start: i,
				end: scan.end,
				bodyStart: open + 1,
				bodyEnd: scan.end - 1,
				body: source.slice(open + 1, scan.end - 1)
			};
		}
		if (next === "[") {
			const scan = this.nested(open + 1, limit, 10, inDoubleQuotes);
			if (!scan.terminated) {
				this.diagnose("UnterminatedArithmetic", i, limit - i);
				return {
					kind: "opaque",
					start: i,
					end: limit,
					substitutions: scan.substitutions
				};
			}
			return {
				kind: "arithmetic",
				command: false,
				start: i,
				end: scan.end,
				bodyStart: open + 1,
				bodyEnd: scan.end - 1,
				substitutions: scan.substitutions
			};
		}
		if (next === "{") {
			const scan = this.nested(open + 1, limit, 2, inDoubleQuotes);
			if (!scan.terminated) {
				this.diagnose("UnterminatedParameterExpansion", i, limit - i);
				return {
					kind: "opaque",
					start: i,
					end: limit,
					substitutions: scan.substitutions
				};
			}
			if (scan.end - 1 === open + 1) this.diagnose("EmptyParameterExpansion", i, scan.end - i);
			return {
				kind: "variable",
				braced: true,
				start: i,
				end: scan.end,
				expressionStart: open + 1,
				expressionEnd: scan.end - 1,
				substitutions: scan.substitutions
			};
		}
		if (next === "'" && !inDoubleQuotes) return this.ansiC(i, open + 1, limit);
		if (next === "\"" && !inDoubleQuotes) return this.doubleQuoted(i, open + 1, true);
		if (isNameStart(next)) {
			let j = open + 1;
			for (;;) {
				const at = skipContinuations(source, j, limit);
				if (at >= limit || !isNameChar(source[at])) break;
				j = at + 1;
			}
			return {
				kind: "variable",
				braced: false,
				start: i,
				end: j,
				expressionStart: open,
				expressionEnd: j,
				substitutions: []
			};
		}
		if (isDigit(next) || isSpecialParameter(next)) return {
			kind: "variable",
			braced: false,
			start: i,
			end: open + 1,
			expressionStart: open,
			expressionEnd: open + 1,
			substitutions: []
		};
	}
	ansiC(i, bodyStart, limit) {
		const source = this.source;
		let j = bodyStart;
		while (j < limit && source[j] !== "'") j += source[j] === "\\" ? 2 : 1;
		if (j >= limit) {
			this.diagnose("UnterminatedAnsiCQuote", i, limit - i);
			return {
				kind: "opaque",
				start: i,
				end: limit,
				substitutions: NO_SUBSTITUTIONS
			};
		}
		const decoded = decodeAnsiC(source, bodyStart, j);
		for (const bad of decoded.invalid) this.diagnose("InvalidAnsiCEscape", bad.offset, bad.length);
		return {
			kind: "ansiC",
			start: i,
			end: j + 1,
			value: decoded.value
		};
	}
	/**
	* A backtick substitution at `i`. `inDoubleQuotes` says whether bash also
	* removes the backslash before `"` in its body.
	*/
	backtick(i, limit, inDoubleQuotes) {
		const scan = this.nested(i + 1, limit, 6);
		if (!scan.terminated) {
			this.diagnose("UnterminatedBacktick", i, limit - i);
			return {
				kind: "opaque",
				start: i,
				end: limit,
				substitutions: NO_SUBSTITUTIONS
			};
		}
		return {
			kind: "commandSubstitution",
			style: "backtick",
			start: i,
			end: scan.end,
			bodyStart: i + 1,
			bodyEnd: scan.end - 1,
			body: backtickBody(this.source, i + 1, scan.end - 1, inDoubleQuotes)
		};
	}
	/**
	* Lex a redirection whose operator starts at `at` (after any fd digits,
	* which start at `from`). Returns the offset after its target.
	*/
	redirection(at, from, fd) {
		const source = this.source;
		const n = this.length;
		const { operator, end: operatorEnd } = this.redirectionOperator(at);
		const segment = this.segment(from);
		segment.compoundAssignment = false;
		let j = operatorEnd;
		for (;;) if (source[j] === " " || source[j] === "	") j += 1;
		else if (source[j] === "\\" && source[j + 1] === "\n") j += 2;
		else break;
		const missing = () => {
			this.diagnose("MissingRedirectionTarget", from, operatorEnd - from);
			const here = operatorEnd;
			return {
				target: {
					start: here,
					end: here,
					parts: [{
						kind: "opaque",
						start: here,
						end: here,
						substitutions: NO_SUBSTITUTIONS
					}]
				},
				end: here
			};
		};
		let resolved;
		if ((operator === "<<" || operator === "<<-") && from >= this.heredocOffUntil) {
			const word = j < n && source[j] !== "#" ? readHeredocDelimiter(source, j, n) : void 0;
			if (word === void 0) resolved = missing();
			else if (word.opaque) {
				this.diagnose("ExpansionInHeredocDelimiter", from, word.end - from);
				const target = this.lexWord(j, NORMAL);
				resolved = {
					target,
					end: target.end
				};
			} else {
				const heredoc = {
					kind: "heredoc",
					delimiter: word.delimiter,
					quoted: word.quoted,
					stripTabs: operator === "<<-",
					operatorStart: from,
					operatorEnd: word.end,
					start: -1,
					end: -1,
					terminated: false,
					expansions: []
				};
				this.pending.push(heredoc);
				resolved = {
					target: heredoc,
					end: word.end
				};
			}
		} else if (j >= n || source[j] === "#" || this.endsWordHere(j)) resolved = missing();
		else {
			const word = this.lexWord(j, NORMAL);
			resolved = {
				target: word,
				end: word.end
			};
		}
		const redirection = {
			start: from,
			end: resolved.end,
			fd,
			operator,
			target: resolved.target
		};
		segment.redirections.push(redirection);
		segment.end = redirection.end;
		return redirection.end;
	}
	redirectionOperator(at) {
		const s = this.source;
		const c = s[at];
		const second = skipContinuations(s, at + 1);
		const third = skipContinuations(s, second + 1);
		const a = s[second];
		const b = s[third];
		const one = (operator) => ({
			operator,
			end: at + 1
		});
		const two = (operator) => ({
			operator,
			end: second + 1
		});
		const three = (operator) => ({
			operator,
			end: third + 1
		});
		if (c === "&") return a === ">" && b === ">" ? three("&>>") : two("&>");
		if (c === ">") {
			if (a === ">") return two(">>");
			if (a === "&") return two(">&");
			if (a === "|") return two(">|");
			return one(">");
		}
		if (a === "<") {
			if (b === "<") return three("<<<");
			if (b === "-") return three("<<-");
			return two("<<");
		}
		if (a === ">") return two("<>");
		if (a === "&") return two("<&");
		return one("<");
	}
	consumeHeredocs(p) {
		const pending = this.pending;
		this.pending = [];
		const { next, bodies } = consumeHeredocBodies(this.source, p, this.length, pending);
		for (let k = 0; k < pending.length; k += 1) {
			const heredoc = pending[k];
			const body = bodies[k];
			heredoc.start = body.start;
			heredoc.end = body.end;
			heredoc.terminated = body.terminated;
			if (!body.terminated) this.diagnose("UnterminatedHeredoc", heredoc.operatorStart, heredoc.operatorEnd - heredoc.operatorStart);
			if (!heredoc.quoted) heredoc.expansions = this.doubleQuotedContent(body.start, body.end, false, true).expansions;
		}
		return next;
	}
};
// ../node_modules/.pnpm/@effected+shell@0.3.3_effect@4.1.7/node_modules/@effected/shell/materialize.js
const commandSubstitution = (source, raw) => ShellCommandSubstitutionPart.make({
	start: raw.start,
	end: raw.end,
	raw: source.slice(raw.start, raw.end),
	style: raw.style,
	body: raw.body,
	bodyStart: raw.bodyStart,
	bodyEnd: raw.bodyEnd
});
const processSubstitution = (source, raw) => ShellProcessSubstitutionPart.make({
	start: raw.start,
	end: raw.end,
	raw: source.slice(raw.start, raw.end),
	direction: raw.direction,
	body: source.slice(raw.bodyStart, raw.bodyEnd),
	bodyStart: raw.bodyStart,
	bodyEnd: raw.bodyEnd
});
const substitution = (source, raw) => raw.kind === "commandSubstitution" ? commandSubstitution(source, raw) : processSubstitution(source, raw);
const substitutions = (source, raws) => raws.map((inner) => substitution(source, inner));
const expansion = (source, raw) => {
	switch (raw.kind) {
		case "commandSubstitution": return commandSubstitution(source, raw);
		case "variable": return ShellVariablePart.make({
			start: raw.start,
			end: raw.end,
			raw: source.slice(raw.start, raw.end),
			braced: raw.braced,
			expression: source.slice(raw.expressionStart, raw.expressionEnd),
			substitutions: substitutions(source, raw.substitutions)
		});
		case "arithmetic": return ShellArithmeticPart.make({
			start: raw.start,
			end: raw.end,
			raw: source.slice(raw.start, raw.end),
			command: raw.command,
			body: source.slice(raw.bodyStart, raw.bodyEnd),
			bodyStart: raw.bodyStart,
			bodyEnd: raw.bodyEnd,
			substitutions: substitutions(source, raw.substitutions)
		});
	}
};
const part = (source, raw) => {
	const span = {
		start: raw.start,
		end: raw.end,
		raw: source.slice(raw.start, raw.end)
	};
	switch (raw.kind) {
		case "bare": return ShellBarePart.make({
			...span,
			value: raw.value
		});
		case "singleQuoted": return ShellSingleQuotedPart.make({
			...span,
			value: raw.value
		});
		case "ansiC": return ShellAnsiCPart.make({
			...span,
			value: raw.value
		});
		case "doubleQuoted": return ShellDoubleQuotedPart.make({
			...span,
			value: raw.value,
			localized: raw.localized,
			expansions: raw.expansions.map((inner) => expansion(source, inner))
		});
		case "variable":
		case "commandSubstitution":
		case "arithmetic": return expansion(source, raw);
		case "processSubstitution": return processSubstitution(source, raw);
		case "glob": return ShellGlobPart.make(span);
		case "brace": return ShellBracePart.make({
			...span,
			substitutions: substitutions(source, raw.substitutions)
		});
		case "tilde": return ShellTildePart.make({
			...span,
			user: raw.user
		});
		case "opaque": return ShellOpaquePart.make({
			...span,
			substitutions: substitutions(source, raw.substitutions)
		});
	}
};
const word = (source, raw) => ShellWord.make({
	start: raw.start,
	end: raw.end,
	raw: source.slice(raw.start, raw.end),
	parts: raw.parts.map((inner) => part(source, inner))
});
const heredoc = (source, raw) => ShellHeredoc.make({
	delimiter: raw.delimiter,
	quoted: raw.quoted,
	stripTabs: raw.stripTabs,
	body: source.slice(raw.start, raw.end),
	start: raw.start,
	end: raw.end,
	terminated: raw.terminated,
	expansions: raw.expansions.map((inner) => expansion(source, inner))
});
const redirection = (source, raw) => ShellRedirection.make({
	fd: raw.fd === void 0 ? none$1() : some(raw.fd),
	operator: raw.operator,
	target: "kind" in raw.target ? heredoc(source, raw.target) : word(source, raw.target),
	start: raw.start,
	end: raw.end
});
const segment = (source, raw) => ShellSegment.make({
	words: raw.words.map((inner) => word(source, inner)),
	assignments: raw.assignments.map((inner) => ShellAssignment.make({
		name: inner.name,
		append: inner.append,
		value: word(source, inner.value),
		subscript: substitutions(source, inner.subscript),
		start: inner.start,
		end: inner.end,
		raw: source.slice(inner.start, inner.end)
	})),
	redirections: raw.redirections.map((inner) => redirection(source, inner)),
	operator: raw.operator === void 0 ? none$1() : some(raw.operator),
	groupDepth: raw.groupDepth,
	start: raw.start,
	end: raw.end
});
/** Lex `input` and materialize its records. Total, synchronous, linear. */
const materialize = (input) => {
	const raw = lex(input);
	return {
		segments: raw.segments.map((inner) => segment(input, inner)),
		comments: raw.comments.map((inner) => ShellComment.make({
			text: input.slice(inner.start + 1, inner.end),
			start: inner.start,
			end: inner.end
		})),
		diagnostics: raw.diagnostics.map((inner) => ShellDiagnostic.make(inner))
	};
};
// ../node_modules/.pnpm/@effected+shell@0.3.3_effect@4.1.7/node_modules/@effected/shell/ShellScript.js
/**
* The result of `ShellSyntax.parse`: a command string lexed and segmented,
* never evaluated.
*
* @remarks
* `segments` are the simple commands in source order. `comments` are the
* `#` comments, which are never words. `diagnostics` record anything the
* parse could not finish, such as an unterminated quote; a script with
* diagnostics is still complete in shape, with the unfinished text held in
* an `opaque` part. Every offset is a UTF-16 index into `source`.
*
* @public
*/
var ShellScript = class ShellScript extends Class("ShellScript")({
	source: String$1,
	segments: ArraySchema(ShellSegment),
	comments: ArraySchema(ShellComment),
	diagnostics: ArraySchema(ShellDiagnostic)
}) {
	/**
	* Every segment resolved to the command it runs, in source order.
	*
	* @remarks
	* One entry per segment, through `ShellCommand.fromSegment`: reserved
	* words skipped, wrappers unwrapped, the name read only when literal.
	* Commands inside command and process substitutions are not included;
	* {@link ShellScript.allCommands} reaches them at every depth.
	*
	* @example
	* ```ts
	* import { ShellSyntax } from "@effected/shell";
	* import { Option } from "effect";
	*
	* const script = ShellSyntax.parse('git add -A && git commit -m "wip"');
	* console.log(script.commands().map((c) => [Option.getOrUndefined(c.name), c.args.map((a) => a.raw)]));
	* // => [ [ 'git', [ 'add', '-A' ] ], [ 'git', [ 'commit', '-m', '"wip"' ] ] ]
	* ```
	*
	* @returns The resolved commands.
	*/
	commands() {
		return this.segments.map((segment) => ShellCommand.fromSegment(segment));
	}
	/**
	* The default {@link ShellScript.allCommands} depth cap.
	*
	* @remarks
	* 16 levels of substitution inside substitution. Real commands rarely
	* pass 3 (a commit message heredoc inside `$(cat <<'EOF' … )` is 1). The
	* cap also sets the walk's character budget, `maxDepth` times the source
	* length.
	*/
	static defaultMaxDepth = 16;
	/**
	* The most records one {@link ShellScript.allCommands} walk holds:
	* scripts (the top-level one included) and truncations together, 10,000.
	*
	* @remarks
	* The substitution that would pass it is recorded as one more
	* {@link ShellTruncation}, with the reason `"budget"`, and the walk
	* stops. Real commands are far inside it: across 56,176 agent Bash tool
	* calls the most substitutions one command held, at every depth, was 14.
	*/
	static walkRecordLimit = 1e4;
	/**
	* The most characters of substitution bodies one
	* {@link ShellScript.allCommands} walk lexes, whatever `maxDepth`:
	* 64 MiB of UTF-16 code units.
	*
	* @remarks
	* A body that would pass it is recorded as a {@link ShellTruncation} with
	* the reason `"budget"`, and the walk stops.
	*/
	static walkCharacterLimit = 67108864;
	/**
	* Every command at every depth: this script and the body of every
	* command and process substitution in it, parsed and walked to `maxDepth`.
	*
	* @remarks
	* The walk is the script plus one {@link ShellNestedScript} per distinct
	* substitution body, breadth first: every body at depth 1 in source
	* order, then every body at depth 2, and so on. The script is depth 0 and
	* a body is one deeper than the script it sits in. `maxDepth` (default
	* {@link ShellScript.defaultMaxDepth}) is the deepest body parsed: a
	* substitution whose body would sit deeper is not parsed but recorded as a
	* {@link ShellTruncation} with the reason `"depth"`, never dropped, so
	* `truncated` is `true` and a guard must refuse the script, since that
	* body may run anything. `maxDepth: 0` parses no body and truncates at
	* every substitution.
	*
	* Each nested script is a full parse, with its own `diagnostics`, which a
	* guard reads as it reads the top-level ones. Backtick bodies are parsed
	* after bash's escape removal, as `body` holds them.
	*
	* The work is bounded by a budget the walk enforces, not one it derives
	* from the shape of the input. A substitution is identified by its span in
	* the text it was found in, so one listed both by a script and inside
	* another listed substitution's body is parsed once, at the shallowest
	* depth it is reached. The bodies lexed total at most `maxDepth` times the
	* source length, at most {@link ShellScript.walkCharacterLimit} characters
	* and at most {@link ShellScript.walkRecordLimit} records (scripts and truncations together); the body that
	* would pass any of these is recorded as a truncation with the reason
	* `"budget"` and the walk stops, so a guard refuses it like any other
	* truncation. For a fixed cap the walk is linear in the input. It holds
	* its pending substitutions on a queue, never the call stack, and never
	* throws.
	*
	* `maxDepth` must be a non-negative number: anything else (`NaN`, a
	* negative number, a string, a bigint) reads as 0, which truncates every
	* substitution, and a fraction rounds down. An absent or `null` `maxDepth`
	* is the default. `Infinity` lifts the depth
	* cap but not the character and script limits.
	*
	* @example
	* ```ts
	* import { ShellSyntax } from "@effected/shell";
	* import { Option } from "effect";
	*
	* const walk = ShellSyntax.parse('echo "$(git log -1 --format=$(cat fmt))"').allCommands();
	* console.log(walk.commands().map((c) => Option.getOrUndefined(c.name)), walk.truncated);
	* // => [ 'echo', 'git', 'cat' ] false
	* const capped = ShellSyntax.parse("echo $(echo $(git commit))").allCommands({ maxDepth: 1 });
	* console.log(capped.truncated, capped.truncations.map((t) => [t.reason, t.depth, t.substitution.body]));
	* // => true [ [ 'depth', 2, 'git commit' ] ]
	* ```
	*
	* @param options - `maxDepth`, the deepest substitution body to parse.
	* @returns The walk: every script parsed and every substitution it stopped at.
	*/
	allCommands(options) {
		const requested = options?.maxDepth ?? ShellScript.defaultMaxDepth;
		const maxDepth = typeof requested === "number" && requested >= 0 ? Math.floor(requested) || 0 : 0;
		const budget = Math.min(maxDepth * this.source.length || 0, ShellScript.walkCharacterLimit);
		const scripts = [ShellNestedScript.make({
			depth: 0,
			script: this,
			substitution: none$1(),
			parent: none$1()
		})];
		const frames = [{
			frame: 0,
			base: 0
		}];
		let nextFrame = 1;
		const truncations = [];
		const queue = [];
		const seen = /* @__PURE__ */ new Set();
		let overflow;
		const enqueue = (index) => {
			const entry = scripts[index];
			const { frame, base } = frames[index];
			for (const part of entry.script.substitutions()) {
				const key = `${frame}:${base + part.start}:${base + part.end}`;
				if (seen.has(key)) continue;
				if (queue.length >= ShellScript.walkRecordLimit - 1) {
					overflow ??= {
						part,
						depth: entry.depth + 1,
						parent: index
					};
					return;
				}
				seen.add(key);
				queue.push({
					part,
					depth: entry.depth + 1,
					parent: index
				});
			}
		};
		enqueue(0);
		let lexed = 0;
		for (let head = 0; head < queue.length; head += 1) {
			const { part, depth, parent } = queue[head];
			const full = scripts.length + truncations.length >= ShellScript.walkRecordLimit;
			if (depth > maxDepth && !full) {
				truncations.push(ShellTruncation.make({
					reason: "depth",
					depth,
					substitution: part,
					parent
				}));
				continue;
			}
			if (full || lexed + part.body.length > budget) {
				truncations.push(ShellTruncation.make({
					reason: "budget",
					depth,
					substitution: part,
					parent
				}));
				break;
			}
			lexed += part.body.length;
			const holder = scripts[parent];
			const at = frames[parent];
			const exact = holder.script.source.slice(part.bodyStart, part.bodyEnd) === part.body;
			frames.push(exact ? {
				frame: at.frame,
				base: at.base + part.bodyStart
			} : {
				frame: nextFrame++,
				base: 0
			});
			scripts.push(ShellNestedScript.make({
				depth,
				script: ShellScript.make({
					source: part.body,
					...materialize(part.body)
				}),
				substitution: some(part),
				parent: some(parent)
			}));
			enqueue(scripts.length - 1);
		}
		if (overflow !== void 0 && !truncations.some((t) => t.reason === "budget")) {
			const { part, depth, parent } = overflow;
			truncations.push(ShellTruncation.make({
				reason: "budget",
				depth,
				substitution: part,
				parent
			}));
		}
		return ShellCommandWalk.make({
			maxDepth,
			scripts,
			truncations
		});
	}
	/**
	* Every command and process substitution at this level, in source order.
	*
	* @remarks
	* Collected from words, assignment subscripts and values (array values included),
	* redirection targets, double-quoted strings, braced parameter expansions,
	* arithmetic expansions and commands, brace-expansion spans, opaque parts,
	* and unquoted heredoc bodies, so a command cannot hide from a caller that
	* walks them. Substitutions nested inside another substitution's body are
	* not listed: {@link ShellScript.allCommands} parses each body and walks
	* them at every depth, or parse one with `ShellSyntax.parse(part.body)`
	* and ask the nested script.
	*
	* @returns The substitutions, sorted by `start`.
	*/
	substitutions() {
		const found = [];
		const expansion = (part) => {
			if (part.kind === "commandSubstitution") found.push(part);
			else for (const inner of part.substitutions) found.push(inner);
		};
		const word = (w) => {
			for (const part of w.parts) switch (part.kind) {
				case "commandSubstitution":
				case "processSubstitution":
					found.push(part);
					break;
				case "variable":
				case "arithmetic":
				case "brace":
				case "opaque":
					for (const inner of part.substitutions) found.push(inner);
					break;
				case "doubleQuoted": for (const inner of part.expansions) expansion(inner);
			}
		};
		for (const segment of this.segments) {
			for (const assignment of segment.assignments) {
				for (const inner of assignment.subscript) found.push(inner);
				word(assignment.value);
			}
			for (const w of segment.words) word(w);
			for (const redirection of segment.redirections) {
				const target = redirection.target;
				if (target.kind === "heredoc") for (const inner of target.expansions) expansion(inner);
				else word(target);
			}
		}
		return found.sort((a, b) => a.start - b.start);
	}
};
/**
* One script in a {@link ShellCommandWalk}: the top-level script, or the
* parsed body of a command or process substitution.
*
* @remarks
* `depth` is 0 for the top-level script and one more than its parent's for a
* body. `substitution` is the part whose `body` was parsed, with offsets into
* the parent's `source`, and `parent` the parent's index in
* `ShellCommandWalk.scripts`; both are `None` for the top-level script.
*
* @public
*/
var ShellNestedScript = class extends Class("ShellNestedScript")({
	depth: Number$1,
	script: ShellScript,
	substitution: Option(ShellSubstitutionPart),
	parent: Option(Number$1)
}) {};
/**
* A substitution {@link ShellScript.allCommands} did not parse.
*
* @remarks
* `reason` is `"depth"` when its body sits deeper than `maxDepth`, and
* `"budget"` when parsing it would pass the walk's character or script
* budget, where the walk stops, so the substitutions after it are not
* listed. `depth` is the depth its body would have had, `substitution` the
* part (its offsets are into the parent's `source`), and `parent` the index
* in `ShellCommandWalk.scripts` of the script it sits in. The body may run
* anything, so a guard that meets one must refuse.
*
* @public
*/
var ShellTruncation = class extends Class("ShellTruncation")({
	reason: Literals(["depth", "budget"]),
	depth: Number$1,
	substitution: ShellSubstitutionPart,
	parent: Number$1
}) {};
/**
* The result of {@link ShellScript.allCommands}: every script it parsed and
* every substitution it stopped at.
*
* @remarks
* `scripts` starts with the top-level script and then holds each distinct
* substitution body, breadth first. `truncations` lists the substitutions
* the walk did not parse, past `maxDepth` or past its budget, in the order
* it reached them; a guard must refuse when it is not empty, which
* `truncated` tells.
*
* @public
*/
var ShellCommandWalk = class extends Class("ShellCommandWalk")({
	maxDepth: Number$1,
	scripts: ArraySchema(ShellNestedScript),
	truncations: ArraySchema(ShellTruncation)
}) {
	/**
	* Whether the walk stopped at a substitution: `truncations` is not empty.
	* A guard must refuse a truncated walk.
	*/
	get truncated() {
		return this.truncations.length > 0;
	}
	/**
	* Every command of every script in the walk, in `scripts` order.
	*
	* @remarks
	* `ShellScript.commands` of each script, concatenated. It does not name
	* the commands of a truncated substitution, so read `truncated` too.
	*
	* @returns The commands.
	*/
	commands() {
		return this.scripts.flatMap((entry) => entry.script.commands());
	}
};
// ../node_modules/.pnpm/@effected+shell@0.3.3_effect@4.1.7/node_modules/@effected/shell/ShellSyntax.js
/**
* Lex and segment shell command strings. Never evaluates, never fails.
*
* @remarks
* The analyzer for untrusted command text, such as a Bash tool call an
* agent hook inspects before it runs. It answers which simple commands the
* string would run, with which words, and where in the source each one is.
* Nothing is expanded or executed: variables, globs, `$(…)` and backticks
* are recorded as marked parts with their spans.
*
* `parse` is total: input the lexer cannot finish becomes an `opaque` part
* plus a diagnostic on the script, never an exception, so a guard cannot
* crash or fall open on odd input. It is the synchronous primitive, for hook
* adapters that run as synchronous host processes; `parseEffect` is the same
* call behind a tracing span.
*
* The result is deliberately not core `CommandLine`'s vocabulary, so it
* cannot be passed straight to a spawner. Anything to execute goes through
* `CommandLine` after validation.
*
* @public
*/
var ShellSyntax = class ShellSyntax {
	constructor() {}
	/**
	* Lex and segment `input` into a {@link ShellScript}.
	*
	* @remarks
	* Total and synchronous: it returns for every string, in time linear in its
	* length, and never throws. Nesting depth is held on explicit stacks, so a
	* megabyte of `$(` is one pass.
	*
	* @example
	* ```ts
	* import { ShellSyntax } from "@effected/shell";
	* import { Option } from "effect";
	*
	* const script = ShellSyntax.parse("cd pkg && FOO=1 git commit -m 'fix: it'");
	* console.log(script.segments.map((s) => s.words.map((w) => Option.getOrUndefined(w.literal))));
	* // => [ [ 'cd', 'pkg' ], [ 'git', 'commit', '-m', 'fix: it' ] ]
	* ```
	*
	* @param input - The command string, as it would be handed to `bash -c`.
	* @returns The parsed script.
	*/
	static parse(input) {
		return ShellScript.make({
			source: input,
			...materialize(input)
		});
	}
	/**
	* {@link ShellSyntax.parse} inside an `Effect`, behind the
	* `ShellSyntax.parseEffect` span.
	*
	* @remarks
	* The error channel is `never`: parsing does not fail. The span is the
	* whole difference from `parse`.
	*
	* @param input - The command string.
	* @returns An effect succeeding with the parsed script.
	*/
	static parseEffect = fn("ShellSyntax.parseEffect")((input) => sync(() => ShellSyntax.parse(input)));
};
/** How many nested command strings (`bash -c`, `eval`) are followed. */
const MAX_NESTING = 8;
/** Splits arguments into options and operands. A word with no literal is an operand placeholder. */
const parseArgs = (args, spec = {}) => {
	const short = spec.short ?? "";
	const stop = spec.stop ?? "";
	const long = spec.long ?? [];
	const operands = [];
	const flags = [];
	const values = [];
	let endOfOptions = false;
	let i = 0;
	while (i < args.length) {
		const arg = args[i++];
		if (endOfOptions || arg === void 0 || arg === "-" || !arg.startsWith("-")) {
			operands.push(arg);
			continue;
		}
		if (arg === "--") {
			endOfOptions = true;
			continue;
		}
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			if (eq >= 0) values.push([arg.slice(0, eq), arg.slice(eq + 1)]);
			else if (long.includes(arg)) values.push([arg, args[i++]]);
			else flags.push(arg);
			continue;
		}
		for (let j = 1; j < arg.length; j++) {
			const letter = arg[j];
			const rest = arg.slice(j + 1);
			if (short.includes(letter)) {
				values.push([letter, rest === "" ? args[i++] : rest]);
				break;
			}
			flags.push(letter);
			if (stop.includes(letter)) break;
		}
	}
	return {
		operands,
		flags,
		values
	};
};
const optionValue = (parsed, ...names) => {
	const found = parsed.values.find(([name]) => names.includes(name));
	return {
		present: found !== void 0,
		value: found?.[1]
	};
};
const hasFlag = (parsed, ...names) => parsed.flags.some((flag) => names.includes(flag));
const paths = (values) => values.filter((value) => value !== void 0 && value !== "");
const as = (kind, values) => values.map((path) => [kind, path]);
/** Operands of a command that writes or deletes every one of them. */
const allOperands = (kind, spec = {}) => (args) => as(kind, paths(parseArgs(args, spec).operands));
const targetDirectory = {
	short: "tS",
	long: ["--target-directory", "--suffix"]
};
/** The destination of `cp`, `ln` and `install`: `-t DIR`, else the last of two or more operands. */
const destinationOf = (parsed) => {
	const directory = optionValue(parsed, "t", "--target-directory");
	if (directory.present) return paths([directory.value]);
	return parsed.operands.length >= 2 ? paths([parsed.operands[parsed.operands.length - 1]]) : [];
};
/** `cp` and `ln`. */
const destinationOnly = (kind, spec) => (args) => as(kind, destinationOf(parseArgs(args, spec)));
const readTee = (args) => {
	const parsed = parseArgs(args);
	return as(hasFlag(parsed, "a", "--append") ? "edit" : "write", paths(parsed.operands));
};
const readMove = (args) => {
	const parsed = parseArgs(args, targetDirectory);
	return as("edit", paths([optionValue(parsed, "t", "--target-directory").value, ...parsed.operands]));
};
const readInstall = (args) => {
	const parsed = parseArgs(args, {
		short: "mogtS",
		long: [
			"--mode",
			"--owner",
			"--group",
			"--target-directory",
			"--suffix",
			"--context"
		]
	});
	return hasFlag(parsed, "d", "--directory") ? as("other", paths(parsed.operands)) : as("write", destinationOf(parsed));
};
const readDd = (args) => as("write", paths(args.map((arg) => arg?.startsWith("of=") ? arg.slice(3) : void 0)));
const readSed = (args) => {
	const normalized = args.filter((arg, index) => !(arg === "" && args[index - 1] === "-i"));
	const parsed = parseArgs(normalized, {
		short: "efl",
		long: [
			"--expression",
			"--file",
			"--line-length"
		],
		stop: "i"
	});
	if (!hasFlag(parsed, "i", "--in-place") && !parsed.values.some(([name]) => name === "--in-place")) return [];
	const scriptGiven = parsed.values.some(([name]) => [
		"e",
		"f",
		"--expression",
		"--file"
	].includes(name));
	return as("edit", paths(scriptGiven ? parsed.operands : parsed.operands.slice(1)));
};
const readPerl = (args) => {
	const parsed = parseArgs(args, {
		short: "eE",
		stop: "iMmFI"
	});
	if (!hasFlag(parsed, "i")) return [];
	const scriptGiven = parsed.values.some(([name]) => name === "e" || name === "E");
	return as("edit", paths(scriptGiven ? parsed.operands : parsed.operands.slice(1)));
};
/** How each command's operands are read: its name (last path segment) to the paths it writes or deletes. */
const OPERAND_READERS = {
	tee: readTee,
	cp: destinationOnly("write", targetDirectory),
	mv: readMove,
	install: readInstall,
	ln: destinationOnly("other", targetDirectory),
	touch: allOperands("other", {
		short: "dtr",
		long: [
			"--date",
			"--reference",
			"--time"
		]
	}),
	mkdir: allOperands("other", {
		short: "m",
		long: ["--mode", "--context"]
	}),
	truncate: allOperands("edit", {
		short: "sr",
		long: [
			"--size",
			"--reference",
			"--io-blocks"
		]
	}),
	rm: allOperands("other"),
	rmdir: allOperands("other"),
	unlink: allOperands("other"),
	dd: readDd,
	sed: readSed,
	perl: readPerl
};
const SHELLS = /* @__PURE__ */ new Set([
	"bash",
	"sh",
	"zsh",
	"dash",
	"ksh"
]);
/** The command string of `bash -c '…'`, when the shell is invoked that way and the string is a plain literal. */
const shellCommandString = (args) => {
	let hasC = false;
	let i = 0;
	while (i < args.length) {
		const arg = args[i];
		if (arg === void 0) return void 0;
		if (arg === "--") {
			i++;
			break;
		}
		if (arg.startsWith("--")) {
			i += arg === "--rcfile" || arg === "--init-file" ? 2 : 1;
			continue;
		}
		if ((arg.startsWith("-") || arg.startsWith("+")) && arg.length > 1) {
			if (arg.startsWith("-") && arg.includes("c")) hasC = true;
			i += arg.endsWith("o") || arg.endsWith("O") ? 2 : 1;
			continue;
		}
		break;
	}
	return hasC && !isMarked(args[i]) ? args[i] : void 0;
};
/**
* Redirections that name a file: `>`, `>>`, `>|`, `&>`, `&>>`, `<>`, and `>&` when its target is not a descriptor,
* with the kind of write each one is.
*/
const WRITING_OPERATORS = /* @__PURE__ */ new Map([
	[">", "write"],
	[">|", "write"],
	["&>", "write"],
	[">&", "write"],
	[">>", "edit"],
	["&>>", "edit"],
	["<>", "edit"]
]);
const literalOf = (word) => getOrUndefined(word.literal);
/** A variable part's value when it is a plain `$NAME` or `${NAME}` of a given variable. */
const plainVariable = (part, vars) => {
	const name = part.expression;
	if (!Object.hasOwn(vars, name)) return void 0;
	return part.raw === `$${name}` || part.raw === `\${${name}}` ? vars[name] : void 0;
};
/**
* A word's text: its literal, or, when it has none, its parts with every plain expansion of a given variable
* replaced. `undefined` when any other part keeps it from being known.
*/
const textOf = (word, vars) => {
	const literal = literalOf(word);
	if (literal !== void 0 || vars === void 0) return literal;
	let text = "";
	for (const part of word.parts) switch (part.kind) {
		case "bare":
		case "singleQuoted":
		case "ansiC":
			text += part.value;
			break;
		case "variable": {
			const value = plainVariable(part, vars);
			if (value === void 0) return void 0;
			text += value;
			break;
		}
		case "doubleQuoted": {
			if (part.raw.includes("\\")) return void 0;
			let rest = part.value;
			let out = "";
			for (const expansion of part.expansions) {
				if (expansion.kind !== "variable") return void 0;
				const value = plainVariable(expansion, vars);
				const at = rest.indexOf(expansion.raw);
				if (value === void 0 || at < 0) return void 0;
				out += rest.slice(0, at) + value;
				rest = rest.slice(at + expansion.raw.length);
			}
			text += out + rest;
			break;
		}
		default: return;
	}
	return text;
};
const baseName = (name) => name.slice(name.lastIndexOf("/") + 1);
/** The directory after `cd`, `undefined` when it cannot be known. */
const cdTarget = (current, args) => {
	const operands = parseArgs(args).operands;
	const dir = operands[0];
	if (dir === void 0 || dir === "" || dir === "-" || dir.startsWith("~") || operands.length > 1) return void 0;
	if (posix.isAbsolute(dir)) return resolve$1(dir);
	return current === void 0 ? void 0 : resolve$1(current, dir);
};
/** Words that open a compound command by being its first word on the line. */
const COMPOUND_OPEN = /* @__PURE__ */ new Set([
	"if",
	"while",
	"until",
	"{"
]);
const COMPOUND_CLOSE = /* @__PURE__ */ new Set([
	"fi",
	"done",
	"esac",
	"}"
]);
/** Words that neither open nor close one and may precede the command. */
const COMPOUND_NEUTRAL = /* @__PURE__ */ new Set([
	"then",
	"elif",
	"else",
	"do",
	"!",
	"coproc"
]);
/** Words that open a compound command and take the rest of the segment as their own header. */
const COMPOUND_HEAD = /* @__PURE__ */ new Set([
	"for",
	"case",
	"select",
	"function"
]);
/** How a segment's leading shell keywords move the compound-command nesting. */
const nestingAfter = (words, nesting) => {
	let level = nesting;
	for (const word of words) {
		const text = literalOf(word);
		if (text === void 0) break;
		if (COMPOUND_OPEN.has(text)) level++;
		else if (COMPOUND_CLOSE.has(text)) level = Math.max(0, level - 1);
		else if (COMPOUND_NEUTRAL.has(text)) continue;
		else if (COMPOUND_HEAD.has(text)) return level + 1;
		else break;
	}
	return level;
};
/** The first word of a segment that is not a keyword leading it, or `undefined`. */
const commandWordOf = (words) => {
	for (const word of words) {
		const text = literalOf(word);
		if (text === void 0 || !(COMPOUND_OPEN.has(text) || COMPOUND_NEUTRAL.has(text) || text === "time")) return word;
	}
};
/** Whether a segment runs behind `coproc`: the word sits among the keywords before its command word. */
const behindCoproc = (words) => {
	for (const word of words) {
		const text = literalOf(word);
		if (text === "coproc") return true;
		if (text === void 0 || !(COMPOUND_OPEN.has(text) || COMPOUND_NEUTRAL.has(text) || text === "time")) return false;
	}
	return false;
};
/**
* Whether the text between two segments holds a `)` outside a comment: a group may have closed there.
*/
const gapClosesGroup = (source, from, to, comments) => {
	for (let at = from; at < to; at++) {
		if (source[at] !== ")") continue;
		if (!comments.some((comment) => comment.start <= at && at < comment.end)) return true;
	}
	return false;
};
/** Marks a word's text as a glob: the rest is its index in `Collector.globs`. Never valid in a real path. */
const GLOB_MARK = "\0glob:";
const escapeRegExp = (text) => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
/** A bracket expression `globOf` translates: one `[…]` with no `[` inside it (so no POSIX class such as `[:alpha:]`). */
const BRACKET = /^\[[!^]?(?:\][^[\]]*|[^[\]]+)\]$/;
/**
* How many `*` and braces one path component may hold, and how many items one brace may hold, before the word is read
* as open. Each one multiplies the regex's backtracking, and a regex test cannot be interrupted by the deadline: at
* these limits one test against a 255-byte name takes a few milliseconds.
*/
const MAX_WILD = 3;
const MAX_BRACE_ITEMS = 16;
/** The regex for a glob part that is exactly `*`, `?` or one bracket expression, else `undefined` (read as open). */
const globPartRe = (raw) => {
	if (raw === "*") return "[^/]*";
	if (raw === "?") return "[^/]";
	if (!BRACKET.test(raw)) return void 0;
	const negated = raw[1] === "!" || raw[1] === "^";
	const body = raw.slice(negated ? 2 : 1, -1).replace(/[\\\]^]/g, "\\$&");
	return `[${negated ? "^" : ""}${body}]`;
};
/**
* A glob word as its literal directory and its patterns, or `undefined` when it starts with an expansion (the
* documented unreadable gap). A bare `*`, a bare `?` and one well-formed `[…]` match within one path component, and a
* brace of plain items becomes an alternation. Any other glob part (a merged run such as `[r]*` or `*?`, a POSIX
* class), a brace that holds a glob character, a `/`, a sequence, a nested brace or over `MAX_BRACE_ITEMS` items, and
* a component with more than `MAX_WILD` stars and braces make the word open: it matches anything below its literal directory. An expansion after a literal
* prefix ends the word: its component matches anything that starts with the prefix, and so does everything below it,
* since the value may hold a `/`.
*/
const globOf = (word) => {
	const segments = [{
		lit: "",
		re: "",
		isGlob: false,
		wild: 0
	}];
	let open = false;
	let cut = false;
	const last = () => segments[segments.length - 1];
	const addText = (text) => {
		text.split("/").forEach((piece, i) => {
			if (i > 0) segments.push({
				lit: "",
				re: "",
				isGlob: false,
				wild: 0
			});
			last().lit += piece;
			last().re += escapeRegExp(piece);
		});
	};
	for (const [index, part] of word.parts.entries()) if (part.kind === "bare" || part.kind === "singleQuoted" || part.kind === "ansiC") addText(part.value);
	else if (part.kind === "doubleQuoted" && part.expansions.length === 0) addText(part.value);
	else if (part.kind === "glob") {
		const re = globPartRe(part.raw);
		last().isGlob = true;
		if (re === void 0) open = true;
		else {
			last().re += re;
			if (re === "[^/]*" && ++last().wild > MAX_WILD) open = true;
		}
	} else if (part.kind === "brace") {
		const inner = part.raw.slice(1, -1);
		last().isGlob = true;
		const items = inner.split(",");
		if (/[/{}$*?[]|\.\./.test(inner) || items.length > MAX_BRACE_ITEMS || ++last().wild > MAX_WILD) open = true;
		else last().re += `(?:${items.map(escapeRegExp).join("|")})`;
	} else {
		if (part.kind === "doubleQuoted" && !part.raw.includes("\\")) {
			const first = part.expansions[0];
			const at = first === void 0 ? -1 : part.value.indexOf(first.raw);
			if (at > 0) addText(part.value.slice(0, at));
		}
		if (index === 0 && segments.length === 1 && last().lit === "") return void 0;
		last().isGlob = true;
		cut = true;
		break;
	}
	const first = segments.findIndex((segment) => segment.isGlob);
	if (first < 0) return void 0;
	const dir = segments.slice(0, first).map((segment) => segment.lit).join("/");
	const at = { dir: dir === "" && first > 0 ? "/" : dir === "" ? "." : dir };
	if (open) return {
		...at,
		glob: "open"
	};
	try {
		const kept = segments.slice(first).filter((segment) => segment.re !== "");
		const glob = kept.map((segment, i) => new RegExp(`^${segment.re}${cut && i === kept.length - 1 ? "" : "$"}`));
		return {
			...at,
			glob: cut && segments[segments.length - 1]?.re === "" ? "open" : glob
		};
	} catch {
		return {
			...at,
			glob: "open"
		};
	}
};
/** A word's text, or for the guard a glob word's mark. */
const wordOf = (word, collector) => {
	collector.check();
	const text = textOf(word, collector.vars);
	if (text !== void 0 || collector.globs === void 0) return text;
	const glob = globOf(word);
	if (glob === void 0) return void 0;
	collector.globs.push(glob);
	return `${GLOB_MARK}${collector.globs.length - 1}`;
};
const isMarked = (arg) => arg?.startsWith(GLOB_MARK) === true;
const emit = (collector, kind, path, cwd) => {
	if (path === void 0 || path === "") return;
	let target = { path };
	if (isMarked(path)) {
		const found = collector.globs?.[Number(path.slice(6))];
		if (found === void 0) return;
		target = {
			path: found.dir,
			glob: found.glob
		};
	}
	if (cwd === void 0) {
		if (!posix.isAbsolute(target.path)) return;
		collector.out.push({
			...target,
			cwd: collector.root,
			kind
		});
		return;
	}
	collector.out.push({
		...target,
		cwd,
		kind
	});
};
/**
* Collects the targets of one script and its nested scripts. Returns `false` when any part of the walk cannot be
* trusted (diagnostics, a truncated walk), so the caller drops everything.
*/
const collect = (source, cwd, depth, collector) => {
	const walk = ShellSyntax.parse(source).allCommands();
	if (walk.truncated) return false;
	const walkHasCase = walk.scripts.some((nested) => nested.script.segments.some((segment) => segment.words.some((word) => literalOf(word) === "case")));
	/** The working directory in effect at each segment, per script of the walk. */
	const cwdAt = [];
	for (const nested of walk.scripts) {
		const index = cwdAt.length;
		if (nested.script.diagnostics.length > 0) return false;
		let start = cwd;
		if (index > 0) {
			const parent = getOrUndefined(nested.parent);
			const sub = getOrUndefined(nested.substitution);
			const parentScript = parent === void 0 ? void 0 : walk.scripts[parent];
			const parentCwd = parent === void 0 ? void 0 : cwdAt[parent];
			if (parentScript === void 0 || parentCwd === void 0 || sub === void 0) return false;
			let at = -1;
			parentScript.script.segments.forEach((segment, i) => {
				if (segment.start <= sub.start) at = i;
			});
			start = at < 0 ? cwd : parentCwd[at];
		}
		const frames = [start];
		const dirty = [false];
		const here = [];
		const hasGroups = nested.script.segments.some((segment) => segment.groupDepth > 0);
		let nesting = 0;
		let poisoned = walkHasCase && hasGroups;
		let previous;
		let previousOperator;
		let inTest = false;
		for (const segment of nested.script.segments) {
			collector.check();
			const depthNow = segment.groupDepth;
			const before = previous?.groupDepth ?? 0;
			const ambiguous = previous !== void 0 && before > 0 && depthNow >= before && dirty[before] === true && gapClosesGroup(nested.script.source, previous.end, segment.start, nested.script.comments);
			while (frames.length > depthNow + 1) {
				frames.pop();
				dirty.pop();
			}
			while (frames.length < depthNow + 1) {
				frames.push(frames[frames.length - 1]);
				dirty.push(false);
			}
			if (ambiguous) for (let level = before; level <= depthNow; level++) frames[level] = void 0;
			nesting = nestingAfter(segment.words, nesting);
			if (poisoned) frames.fill(void 0);
			const current = frames[frames.length - 1];
			here.push(current);
			const opens = commandWordOf(segment.words)?.raw === "[[";
			const touchesTest = inTest || opens;
			if (opens) inTest = true;
			const closer = segment.words.find((word) => word.raw === "]]");
			if (closer !== void 0) inTest = false;
			const redirections = touchesTest ? closer === void 0 ? [] : segment.redirections.filter((redirection) => redirection.start >= closer.end) : segment.redirections;
			for (const redirection of redirections) {
				const kind = WRITING_OPERATORS.get(redirection.operator);
				if (kind === void 0 || redirection.target.kind !== "word") continue;
				const target = wordOf(redirection.target, collector);
				if (redirection.operator === ">&" && target !== void 0 && /^(\d+|-)$/.test(target)) continue;
				emit(collector, kind, target, current);
			}
			const command = ShellCommand.fromSegment(segment);
			const name = getOrUndefined(command.name);
			const args = command.args.map((word) => wordOf(word, collector));
			const operator = getOrUndefined(segment.operator);
			if (name !== void 0) {
				const base = baseName(name);
				if ((base === "cd" || base === "pushd") && args.some(isMarked)) {
					for (const arg of args) if (isMarked(arg)) emit(collector, "other", arg, current);
					frames[frames.length - 1] = void 0;
					dirty[dirty.length - 1] = true;
				} else if (base === "cd" || base === "pushd") {
					if (!([
						"|",
						"|&",
						"&"
					].includes(operator ?? "") || ["|", "|&"].includes(previousOperator ?? "") || behindCoproc(segment.words)) && command.wrappers.length === 0) {
						if (nesting > 0) {
							poisoned = true;
							frames.fill(void 0);
						} else frames[frames.length - 1] = operator === "||" || previousOperator === "||" ? void 0 : cdTarget(current, args);
						dirty[dirty.length - 1] = true;
					}
				} else if (base === "popd") {
					frames[frames.length - 1] = void 0;
					dirty[dirty.length - 1] = true;
				} else if (SHELLS.has(base) || base === "eval") {
					const text = base === "eval" ? evalString(args) : shellCommandString(args);
					if (text !== void 0 && depth < MAX_NESTING && !collect(text, current, depth + 1, collector)) return false;
				} else {
					const reader = OPERAND_READERS[base];
					if (reader !== void 0) for (const [kind, path] of reader(args)) emit(collector, kind, path, current);
				}
			}
			previous = segment;
			previousOperator = operator;
		}
		cwdAt.push(here);
	}
	return true;
};
/** `eval`'s words joined by spaces, when every one is a plain literal. */
const evalString = (args) => args.length > 0 && args.every((arg) => arg !== void 0 && !isMarked(arg)) ? args.join(" ") : void 0;
/** The classified targets, or `undefined` when the command could not be read (diagnostics, a truncated walk). */
const readCommand = (command, cwd, options) => {
	try {
		const collector = {
			out: [],
			root: cwd,
			vars: options.vars,
			check: options.deadline ?? noDeadline,
			...options.globs === true ? { globs: [] } : {}
		};
		return collect(command, cwd, 0, collector) ? collector.out : void 0;
	} catch (error) {
		if (error instanceof DeadlineExceeded) throw error;
		return;
	}
};
/** Characters that end a word in the literal scan, outside quotes. */
const SCAN_BREAK = /[\s;&|()<>`]/;
/** Characters from which on a word is an expansion or a pattern the scan cannot judge. */
const SCAN_CUT = /[$*?[{~]/;
/**
* The words of a command, read loosely: a quote pair groups (its quotes dropped, an unclosed one runs to the end), a
* backslash keeps the next character, and anything else in `SCAN_BREAK` ends a word.
*/
const scanWords = (command, check) => {
	const words = [];
	let word = "";
	let quote;
	for (let i = 0; i < command.length; i++) {
		if (i % 4096 === 0) check();
		const char = command[i];
		if (quote !== void 0) {
			if (char === quote) quote = void 0;
			else if (char === "\\" && quote === "\"" && i + 1 < command.length) word += command[++i];
			else word += char;
		} else if (char === "'" || char === "\"") quote = char;
		else if (char === "\\" && i + 1 < command.length) word += command[++i];
		else if (SCAN_BREAK.test(char)) {
			if (word !== "") words.push(word);
			word = "";
		} else word += char;
	}
	if (word !== "") words.push(word);
	return words;
};
/**
* Every literal word of a command the parser could not read, as a target: backslash-newline pairs joined first (as
* bash does), the text after an `=` taken too (`of=`, `--target-directory=`), each cut where an expansion or glob
* starts. Each word resolves against `cwd` and against every directory a `cd` or `pushd` word names, so a path in a
* read-only root is still judged; the targets are deduplicated by resolved path. Over-reporting is the point: a
* false deny is acceptable, a missed write is not. `undefined` past `MAX_SCAN_PAIRS` pairs, when the command is too
* big to check within the hook's timeout.
*/
const literalScan = (command, cwd, check) => {
	const tokens = scanWords(command.replace(/\\\r?\n/g, ""), check);
	const words = /* @__PURE__ */ new Set();
	for (const token of tokens) {
		check();
		for (const piece of [token, token.slice(token.lastIndexOf("=") + 1)]) {
			const cut = piece.search(SCAN_CUT);
			const text = cut < 0 ? piece : piece.slice(0, cut);
			if (text !== "") words.add(text);
		}
	}
	const dirs = /* @__PURE__ */ new Set([cwd]);
	tokens.forEach((token, i) => {
		const next = tokens[i + 1];
		if ((token === "cd" || token === "pushd") && next !== void 0 && !SCAN_CUT.test(next)) dirs.add(posix.isAbsolute(next) ? resolve$1(next) : resolve$1(cwd, next));
	});
	const globDirs = /* @__PURE__ */ new Set();
	for (const token of tokens) {
		const at = token.search(/[*?[{]/);
		if (at >= 0) globDirs.add(token.slice(0, token.lastIndexOf("/", at) + 1) || ".");
	}
	const relative = [...words, ...globDirs].filter((word) => !posix.isAbsolute(word)).length;
	if (words.size + globDirs.size - relative + relative * dirs.size > 2e3) return void 0;
	const seen = /* @__PURE__ */ new Set();
	const out = [];
	for (const path of words) for (const dir of posix.isAbsolute(path) ? [cwd] : dirs) {
		check();
		const at = resolve$1(dir, path);
		if (seen.has(at)) continue;
		seen.add(at);
		out.push({
			path,
			cwd: dir
		});
	}
	for (const path of globDirs) {
		check();
		for (const dir of posix.isAbsolute(path) ? [cwd] : dirs) out.push({
			path,
			cwd: dir,
			glob: "open"
		});
	}
	return out;
};
/**
* What the access guard reads from a shell command: its targets, and whether they are all of them. `complete` is
* false when the command is over `MAX_COMMAND_LENGTH`, or the parser could not read it and the fallback scan was
* over its pair budget; the guard then denies, since it could not check the command in time. Throws
* `DeadlineExceeded` when `deadline` passes while reading.
*/
const guardTargets = (command, cwd, deadline = noDeadline) => {
	if (command.length > 262144) return {
		targets: [],
		complete: false
	};
	const read = readCommand(command, cwd, {
		globs: true,
		deadline
	});
	if (read !== void 0) return {
		targets: read.map(({ kind: _kind, ...target }) => target),
		complete: true
	};
	const scanned = literalScan(command, cwd, deadline);
	return scanned === void 0 ? {
		targets: [],
		complete: false
	} : {
		targets: scanned,
		complete: true
	};
};
// src/guard/main.ts
/** The tools whose `file_path` (or `notebook_path`) is a write. Each host's edit-tool names map onto these. */
const WRITE_TOOLS = [
	"Write",
	"Edit",
	"MultiEdit",
	"NotebookEdit"
];
const FAILED_UNEXPECTEDLY = "okfit: the access guard failed unexpectedly; allowing this call.\n";
const CLI_FAILED = "okfit: could not ask the okfit CLI what is read-only; allowing this call.\n";
const ALLOW = { decision: "allow" };
/** The exact refusal text: three lines joined by a newline, no trailing newline. */
const denyReason = (path, root) => [
	`okfit: refusing to write ${path}.`,
	`It is inside ${root.kind} "${root.name}", which this project mounts read-only (access = "read" in ${root.where}).`,
	"Make the change in that repository itself, or ask the user to set access = \"read-write\" for it if this project should write there."
].join("\n");
/** The refusal for a command the guard could neither parse nor scan within its budget. */
const TOO_COMPLEX_REASON = [
	"okfit: refusing to run this command unchecked.",
	"The access guard could not check it against what this project mounts read-only in time: it is too long or too complex to read, or names a path too long to resolve.",
	"Split it into smaller commands, or ask the user to run it."
].join("\n");
/** How long the guard may spend reading and resolving one call's targets, in milliseconds. */
const GUARD_BUDGET_MS = 3e3;
/**
* The latest the guard may still be working, in milliseconds after the invocation started, whatever the CLI call
* took: under the hook's 10 s timeout, past which the host runs the tool unchecked.
*/
const GUARD_TOTAL_MS = 9e3;
/** A path function that resolves each argument once per call to `decide`. */
const memo = (fn) => {
	const cache = /* @__PURE__ */ new Map();
	return (path) => {
		if (cache.has(path)) return cache.get(path);
		const value = fn(path);
		cache.set(path, value);
		return value;
	};
};
/** The target as written when it is absolute, else resolved against its own working directory. */
const shownPath = (target) => isAbsolute(target.path) ? target.path : resolve$1(target.cwd, target.path);
const asRequest = (value) => {
	if (!isRecord(value)) return void 0;
	const r = value;
	if (typeof r.tool !== "string" || typeof r.cwd !== "string" || typeof r.project_dir !== "string") return void 0;
	return {
		tool: r.tool,
		cwd: r.cwd,
		project_dir: r.project_dir,
		...typeof r.file_path === "string" ? { file_path: r.file_path } : {},
		...typeof r.command === "string" ? { command: r.command } : {},
		...typeof r.patch === "string" ? { patch: r.patch } : {},
		...typeof r.notebook_path === "string" ? { notebook_path: r.notebook_path } : {}
	};
};
/**
* Allow or deny one tool call. Never throws: anything unexpected is an allow, except running out of time, which is
* the too-complex deny. The time budget starts once the snapshot is loaded: `GUARD_BUDGET_MS` of reading and
* resolving, and never past `GUARD_TOTAL_MS` after the invocation started.
*/
const decide = (input, deps) => {
	const now = deps.now ?? (() => performance.now());
	const startedAt = deps.startedAt ?? now();
	try {
		const request = asRequest(input);
		if (request === void 0) return ALLOW;
		const isBash = request.tool === "Bash";
		const isPatch = request.tool === "Patch";
		if (!isBash && !isPatch && !WRITE_TOOLS.includes(request.tool)) return ALLOW;
		const filePath = request.file_path ?? (request.tool === "NotebookEdit" ? request.notebook_path : void 0);
		const subject = isBash ? request.command : isPatch ? request.patch : filePath;
		if (subject === void 0) return ALLOW;
		const roots = deps.snapshot(request.project_dir)?.envelope.roots ?? [];
		if (roots.length === 0) return ALLOW;
		const check = deadlineAt(Math.min(now() + GUARD_BUDGET_MS, startedAt + GUARD_TOTAL_MS), now);
		let targets;
		if (isBash) {
			const read = deps.targets === void 0 ? guardTargets(subject, request.cwd, check) : {
				targets: deps.targets(subject, request.cwd),
				complete: true
			};
			if (!read.complete) return {
				decision: "deny",
				reason: TOO_COMPLEX_REASON
			};
			targets = read.targets;
		} else targets = isPatch ? patchTargets(subject, request.cwd) : [{
			path: subject,
			cwd: request.cwd
		}];
		const real = memo(deps.real);
		const readLink = memo(deps.readLink ?? nodeReadLink);
		for (const target of targets) {
			check();
			if (tooLong(target.path, target.cwd)) return {
				decision: "deny",
				reason: TOO_COMPLEX_REASON
			};
			const root = target.glob === void 0 ? rootOf(target.path, target.cwd, roots, real, readLink, check) : globRootOf(target.path, target.cwd, target.glob, roots, real, readLink, check);
			if (root !== void 0) return {
				decision: "deny",
				reason: denyReason(shownPath(target), root)
			};
		}
		return ALLOW;
	} catch (error) {
		if (error instanceof DeadlineExceeded) return {
			decision: "deny",
			reason: TOO_COMPLEX_REASON
		};
		deps.onError?.(error);
		return ALLOW;
	}
};
const readStdin = async () => {
	const chunks = [];
	for await (const chunk of stdin) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks).toString("utf8");
};
const run = async () => {
	let verdict = ALLOW;
	try {
		const input = JSON.parse(await readStdin());
		let cliFailed = false;
		const snapshot = (projectDir) => loadSnapshot(projectDir, {
			cacheDir: defaultCacheDir(),
			context: () => {
				const answer = runContext(projectDir, process.env);
				if (readEnvelope(answer) === void 0) cliFailed = true;
				return answer;
			}
		});
		let threw = false;
		verdict = decide(input, {
			snapshot,
			real: nodeRealPath,
			startedAt: 0,
			onError: () => {
				threw = true;
			}
		});
		if (threw) process.stderr.write(FAILED_UNEXPECTEDLY);
		else if (cliFailed) process.stderr.write(CLI_FAILED);
	} catch {
		verdict = ALLOW;
		process.stderr.write(FAILED_UNEXPECTEDLY);
	}
	stdout.write(`${JSON.stringify(verdict)}\n`);
};
/** True when this module is the script node was started on, not merely imported (by a test). */
const isEntry = () => {
	const entry = process.argv[1];
	if (entry === void 0) return false;
	try {
		return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
};
if (isEntry()) {
	process.on("uncaughtException", () => {
		process.stderr.write(FAILED_UNEXPECTEDLY);
		stdout.write(`${JSON.stringify(ALLOW)}\n`);
		process.exit(0);
	});
	await run();
	process.exitCode = 0;
}
export { GUARD_BUDGET_MS, GUARD_TOTAL_MS, TOO_COMPLEX_REASON, WRITE_TOOLS, decide, denyReason };
