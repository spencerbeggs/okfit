import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { MountPlumbing } from "@okfit/engine";
import { Effect } from "effect";
import { cloneSpec, makeWorld, submoduleSpec, writeMarkerScript } from "./mounts.js";
import { gitOut, makeRemote } from "./remotes.js";

/**
 * A mounted checkout whose repository uses a submodule itself. The spec's remote gains a submodule `sub` that points at a
 * second remote; the checkout is mounted (a `clone` or a `submodule`), `sub` is initialised by hand, and everything a
 * nested repository could run is armed with a marker: `sub`'s own `remote.origin.uploadpack`, its `post-checkout` and
 * `reference-transaction` hooks, and a `submodule.sub.update = !<program>` in the checkout's own config (an allowed key).
 * `advance` moves the nested remote, moves `sub`'s gitlink in the spec's remote and adds a file there.
 */
export const withNested = (kind: "clone" | "submodule") =>
	Effect.gen(function* () {
		const plumbing = yield* MountPlumbing;
		const w = yield* makeWorld;
		const nested = yield* makeRemote(w.dir, { "n.md": "n\n" }, { name: "nested" });
		const work = join(w.dir, "work");
		gitOut(w.dir, ["clone", "-q", w.remote.url, work]);
		gitOut(work, ["submodule", "add", "-q", nested.url, "sub"]);
		gitOut(work, ["commit", "-q", "-m", "add sub"]);
		gitOut(work, ["push", "-q", "origin", "main"]);
		const spec = kind === "clone" ? cloneSpec(w) : submoduleSpec(w);
		yield* plumbing.mount(spec);
		gitOut(spec.path, ["submodule", "update", "--init", "-q", "sub"]);
		const marker = join(w.dir, "nested-uploadpack.marker");
		const script = writeMarkerScript(join(w.dir, "nested-uploadpack.sh"), marker, 'exec git upload-pack "$@"');
		const modules = join(gitOut(spec.path, ["rev-parse", "--absolute-git-dir"]), "modules", "sub");
		gitOut(spec.path, ["config", "-f", join(modules, "config"), "remote.origin.uploadpack", script]);
		const markers = [marker];
		for (const hook of ["post-checkout", "reference-transaction"]) {
			const hookMarker = join(w.dir, `nested-${hook}.marker`);
			writeMarkerScript(join(modules, "hooks", hook), hookMarker);
			markers.push(hookMarker);
		}
		const updateMarker = join(w.dir, "nested-update.marker");
		const updateScript = writeMarkerScript(join(w.dir, "nested-update.sh"), updateMarker);
		gitOut(spec.path, ["config", "submodule.sub.update", `!${updateScript}`]);
		markers.push(updateMarker);
		const nestedHead = () => gitOut(join(spec.path, "sub"), ["rev-parse", "HEAD"]);
		let round = 0;
		const advance = Effect.gen(function* () {
			round += 1;
			yield* nested.push({ [`n${String(round)}.md`]: "n\n" }, `nested ${String(round)}`);
			gitOut(join(work, "sub"), ["fetch", "-q", "origin"]);
			gitOut(join(work, "sub"), ["checkout", "-q", "origin/main"]);
			writeFileSync(join(work, `moved${String(round)}.md`), "m\n");
			gitOut(work, ["add", "-A"]);
			gitOut(work, ["commit", "-q", "-m", `move sub ${String(round)}`]);
			gitOut(work, ["push", "-q", "origin", "main"]);
		});
		return { plumbing, w, spec, marker, markers, advance, nestedHead };
	});
