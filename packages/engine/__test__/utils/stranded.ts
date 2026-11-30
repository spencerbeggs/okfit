import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MountPlumbing } from "@okfit/engine";
import { Effect } from "effect";
import { fingerprint, makeWorld, submoduleSpec, writeMarkerScript } from "./mounts.js";
import { gitOut } from "./remotes.js";

/**
 * A registered submodule that is NOT initialised in a consumer clone, with a hand-made repository sitting at its path:
 * the consumer's clone of the superproject registers `vendor/docs`; at that path is a `git clone` of the remote on a
 * branch `mywork` with a local commit. `armed` adds a `post-checkout` hook and `core.fsmonitor`, each writing its own
 * marker OUTSIDE the checkout: a raw `git submodule update --init` runs both and moves HEAD to the pin.
 */
export const strandedWorld = (options: { readonly armed: boolean }) =>
	Effect.gen(function* () {
		const plumbing = yield* MountPlumbing;
		const w = yield* makeWorld;
		yield* plumbing.mount(submoduleSpec(w));
		gitOut(w.superRoot, ["commit", "-q", "-m", "add docs"]);
		const fresh = join(w.dir, "fresh");
		gitOut(w.dir, ["clone", "-q", w.superRoot, fresh]);
		const spec = submoduleSpec(w, { superproject: fresh, path: join(fresh, "vendor", "docs") });
		mkdirSync(join(fresh, "vendor"), { recursive: true });
		gitOut(fresh, ["clone", "-q", w.remote.url, spec.path]);
		gitOut(spec.path, ["checkout", "-q", "-b", "mywork"]);
		writeFileSync(join(spec.path, "mine.md"), "mine\n");
		gitOut(spec.path, ["add", "mine.md"]);
		gitOut(spec.path, ["commit", "-q", "-m", "my work"]);
		const marks = {
			postCheckout: join(w.dir, "stranded-post-checkout.marker"),
			fsmonitor: join(w.dir, "stranded-fsmonitor.marker"),
		};
		if (options.armed) {
			mkdirSync(join(spec.path, ".git", "hooks"), { recursive: true });
			writeMarkerScript(join(spec.path, ".git", "hooks", "post-checkout"), marks.postCheckout);
			gitOut(spec.path, [
				"config",
				"core.fsmonitor",
				writeMarkerScript(join(w.dir, "stranded-fsmonitor.sh"), marks.fsmonitor),
			]);
		}
		return {
			plumbing,
			w,
			fresh,
			spec,
			marks,
			anyRan: () => Object.values(marks).some((marker) => existsSync(marker)),
			/** `snapshot` itself runs raw git in the checkout, which runs an armed fsmonitor: clear the markers after taking one. */
			clearMarks: () => {
				for (const marker of Object.values(marks)) rmSync(marker, { force: true });
			},
			/** Everything the checkout and the consumer's clone hold that a skip must leave alone. */
			snapshot: () => ({
				checkout: fingerprint(spec.path),
				branch: gitOut(spec.path, ["rev-parse", "--abbrev-ref", "HEAD"]),
				checkoutConfig: gitOut(spec.path, ["config", "--local", "--list"]),
				consumerIndex: gitOut(fresh, ["ls-files", "-s"]),
				consumerConfig: gitOut(fresh, ["config", "--local", "--list"]),
				consumerStatus: gitOut(fresh, ["status", "--porcelain"]),
			}),
		};
	});
