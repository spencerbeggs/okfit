import type { FileSystem } from "effect";
import { Effect } from "effect";

/**
 * A `FileSystem` in which every member records its name and dies, so a test that must prove "no filesystem call was
 * made" fails loudly if one is. A Proxy is the one honest way to cover every member, including ones added later.
 */
export const failingFileSystem = (calls: Array<string>): FileSystem.FileSystem =>
	new Proxy({} as FileSystem.FileSystem, {
		get: (_target, key) => (): Effect.Effect<never> => {
			calls.push(String(key));
			return Effect.die(`unexpected FileSystem.${String(key)}`);
		},
	});
