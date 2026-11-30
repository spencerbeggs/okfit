import { Git } from "@effected/git";
import { MountPlumbing } from "@okfit/engine";
import { Layer } from "effect";

/**
 * The plumbing beside the `Git` it runs on. Bound once at module scope and provided only to the commands that act on
 * checkouts (`bundles`, and `context` for its read-only advice): no other command builds it.
 *
 * @internal
 */
export const MountLayer = MountPlumbing.layer.pipe(Layer.provideMerge(Git.layer));
