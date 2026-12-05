import type { BundleEntry, BundleSessionShape, RevalidateTier } from "@okfit/engine";
import { Effect, Option, Ref } from "effect";
import type { SessionHandle, SessionRegistryShape } from "../../src/session/registry.js";

/** One recorded call on the fake session or scheduler, in call order. */
export type FakeCall =
	| { readonly op: "open" | "change"; readonly path: string; readonly text: string; readonly version?: number }
	| { readonly op: "close"; readonly path: string }
	| { readonly op: "schedule"; readonly tier: RevalidateTier };

const unused = (name: string) => () => Effect.die(`fake: ${name} is not used by this test`);

/**
 * A `SessionRegistryShape` owning every path under `bundleRoot` with one
 * handle whose session and scheduler record their calls into `calls`. Any
 * member a test does not exercise dies.
 */
export const makeFakeRegistry = (
	bundleRoot: string,
): { readonly registry: SessionRegistryShape; readonly calls: Array<FakeCall> } => {
	const calls: Array<FakeCall> = [];
	const session = {
		root: bundleRoot,
		open: (path: string, text: string, version?: number) =>
			Effect.sync(() => void calls.push({ op: "open", path, text, ...(version === undefined ? {} : { version }) })),
		change: (path: string, text: string, version?: number) =>
			Effect.sync(() => void calls.push({ op: "change", path, text, ...(version === undefined ? {} : { version }) })),
		close: (path: string) => Effect.sync(() => void calls.push({ op: "close", path })),
		watchedFilesChanged: unused("watchedFilesChanged"),
		revalidate: unused("revalidate"),
		bundle: unused("bundle"),
		graph: unused("graph"),
		config: () => {
			throw new Error("fake: config is not used by this test");
		},
	} as unknown as BundleSessionShape;
	const entry = { name: "fake", root: bundleRoot, projectRoot: bundleRoot } as unknown as BundleEntry;
	const handle: SessionHandle = {
		folder: bundleRoot,
		bundleRoot,
		name: "fake",
		own: true,
		access: "read-write",
		entry,
		session,
		scheduler: {
			schedule: (tier) => Effect.sync(() => void calls.push({ op: "schedule", tier })),
			settle: Effect.void,
		},
		references: Ref.makeUnsafe(Option.none()),
	};
	const owns = (path: string) => path === bundleRoot || path.startsWith(`${bundleRoot}/`);
	const sessionFor = ((path: string, options?: { readonly resolve?: boolean }) =>
		options?.resolve === true
			? Effect.succeed({
					handle: owns(path) ? Option.some(handle) : Option.none<SessionHandle>(),
					choice: owns(path) ? { _tag: "Chosen" as const, entry, path } : undefined,
					resolution: undefined,
					rebuilt: [],
				})
			: Effect.succeed(
					owns(path) ? Option.some(handle) : Option.none<SessionHandle>(),
				)) as SessionRegistryShape["sessionFor"];
	const registry: SessionRegistryShape = {
		setFolders: unused("setFolders"),
		addFolders: unused("addFolders"),
		removeFolders: unused("removeFolders"),
		sessionFor,
		sessionAt: (path) => Effect.succeed(owns(path) ? Option.some(handle) : Option.none<SessionHandle>()),
		sessions: Effect.succeed([handle]),
		folders: unused("folders")(),
		refreshFolder: unused("refreshFolder"),
		warm: unused("warm"),
		failed: Effect.succeed([]),
		check: unused("check"),
		rebuild: unused("rebuild"),
	};
	return { registry, calls };
};
