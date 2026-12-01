import { resolve, sep } from "node:path";

export interface ReadOnlyRoot {
	readonly path: string;
	readonly kind: "checkout" | "bundle";
	readonly name: string;
	readonly where: string;
}

export interface Envelope {
	readonly projectRoot: string;
	readonly cliVersion: string;
	readonly roots: ReadonlyArray<ReadOnlyRoot>;
	readonly configFiles: ReadonlyArray<string>;
	/** How many checkouts are managed, present and read-write; absent in a snapshot written before this was counted. */
	readonly writableCheckouts?: number;
}

interface Source {
	readonly path: string;
	readonly tier: string;
}

interface Entry {
	readonly name: string;
	readonly path: string;
	readonly access: string;
	readonly declaredIn: string;
}

/** A plain object (not an array, not null). */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const asArray = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

const readSource = (value: unknown): Source | undefined =>
	isRecord(value) && typeof value.path === "string" && typeof value.tier === "string"
		? { path: value.path, tier: value.tier }
		: undefined;

const readEntry = (value: unknown): Entry | undefined =>
	isRecord(value) &&
	typeof value.name === "string" &&
	typeof value.path === "string" &&
	typeof value.access === "string"
		? {
				name: value.name,
				path: value.path,
				access: value.access,
				declaredIn: typeof value.declared_in === "string" ? value.declared_in : "project",
			}
		: undefined;

const defined = <T>(value: T | undefined): value is T => value !== undefined;

const whereText = (declaredIn: string, sources: ReadonlyArray<Source>): string => {
	const tier = declaredIn === "local" ? "local" : "project";
	const label = tier === "local" ? "the local config file" : "the project config";
	const same = sources.filter((source) => source.tier === tier);
	return same.length === 1 && same[0] !== undefined ? `${label} (${same[0].path})` : label;
};

/** Whether `path` is `root` or lies beneath it, by path segments. */
export const isInside = (path: string, root: string): boolean =>
	path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** `undefined` when the value is not a context envelope (no string `project_root`). */
export const readEnvelope = (value: unknown): Envelope | undefined => {
	if (!isRecord(value) || typeof value.project_root !== "string") return undefined;
	const projectRoot = value.project_root;
	const sources = asArray(value.config_sources).map(readSource).filter(defined);

	const roots: Array<ReadOnlyRoot> = [];
	const readCheckoutPaths: Array<string> = [];
	for (const checkout of asArray(value.checkouts).map(readEntry).filter(defined)) {
		if (checkout.access !== "read") continue;
		const path = resolve(projectRoot, checkout.path);
		readCheckoutPaths.push(path);
		roots.push({ path, kind: "checkout", name: checkout.name, where: whereText(checkout.declaredIn, sources) });
	}
	for (const bundle of asArray(value.bundles).map(readEntry).filter(defined)) {
		if (bundle.access !== "read") continue;
		const path = resolve(projectRoot, bundle.path);
		if (readCheckoutPaths.some((root) => isInside(path, root))) continue;
		roots.push({ path, kind: "bundle", name: bundle.name, where: whereText(bundle.declaredIn, sources) });
	}

	const writableCheckouts = asArray(value.checkouts).filter(
		(entry) => isRecord(entry) && entry.access === "read-write" && entry.managed === true && entry.state === "present",
	).length;

	return {
		projectRoot,
		writableCheckouts,
		cliVersion: typeof value.cli_version === "string" ? value.cli_version : "",
		roots,
		configFiles: sources.map((source) => source.path),
	};
};
