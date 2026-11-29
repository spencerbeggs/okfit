import { MemoryFileSystem } from "@effected/memfs";
import { Layer } from "effect";
import type { TestServices } from "./platform.js";
import { TestPlatform } from "./platform.js";

/**
 * The live test platform whose `FileSystem` calls `onCall(method, path)` before every path-taking member
 * (`readFile`, `lstat`, `realPath`, ...), synchronously, so a test can change the disk at a chosen call. Built on the
 * kit's `MemoryFileSystem.layerSpied`, whose spies run before the call and also observe the members core derives from
 * another (`readFile` sees `readFileString`). Test-only.
 */
export const callHook = (onCall: (method: string, path: string) => void): Layer.Layer<TestServices> => {
	const spies = MemoryFileSystem.spiesWith((method, paths) => {
		const [first] = paths;
		if (first !== undefined) onCall(method, first);
	});
	return Layer.provideMerge(MemoryFileSystem.layerSpied(spies), TestPlatform);
};
