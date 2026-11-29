import { Effect, FileSystem, Layer } from "effect";
import type { TestServices } from "./platform.js";
import { TestPlatform } from "./platform.js";

/**
 * The live test platform whose `FileSystem` calls `onCall(method, path)` before every path-taking member
 * (`readFile`, `lstat`, `realPath`, ...), synchronously, so a test can change the disk at a chosen call. Everything
 * else delegates untouched. Test-only.
 */
export const callHook = (onCall: (method: string, path: string) => void): Layer.Layer<TestServices> => {
	const wrapped = Layer.effect(FileSystem.FileSystem)(
		Effect.map(FileSystem.FileSystem, (fs): FileSystem.FileSystem => {
			const hooked: Record<string, unknown> = { ...fs };
			for (const [name, member] of Object.entries(fs)) {
				if (typeof member !== "function") continue;
				hooked[name] = (first: unknown, ...rest: ReadonlyArray<unknown>) => {
					if (typeof first === "string") onCall(name, first);
					return (member as (...args: ReadonlyArray<unknown>) => unknown)(first, ...rest);
				};
			}
			return hooked as unknown as FileSystem.FileSystem;
		}),
	);
	return Layer.provideMerge(wrapped, TestPlatform);
};
