import type { MemoryFileSystemFaults } from "@effected/memfs";
import { MemoryFileSystem } from "@effected/memfs";
import type { FileSystem, Layer } from "effect";

/**
 * Every method of the memfs `FileSystem`, found on a throwaway volume so a member added upstream is covered without an
 * edit here. A fault key naming no member would throw at construction, so the list cannot drift from the real one.
 */
const members = Object.entries(MemoryFileSystem.makeSync().fileSystem)
	.filter(([, member]) => typeof member === "function")
	.map(([name]) => name);

/**
 * A `FileSystem` whose every method dies (a defect `Effect.catch` cannot absorb) when called, for proving a program
 * reads nothing: an empty memfs volume with a `MemoryFileSystem.die` fault on each member.
 */
export const dyingFileSystem: Layer.Layer<FileSystem.FileSystem> = MemoryFileSystem.layerWith(
	{},
	{
		faults: Object.fromEntries(
			members.map((name) => [name, MemoryFileSystem.die(`FileSystem.${name} must not be called`)]),
		) as MemoryFileSystemFaults,
	},
);
