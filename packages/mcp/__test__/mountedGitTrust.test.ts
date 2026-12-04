import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { copyMountedSetProject } from "./utils/fixtureProject.js";
import { makeHarness } from "./utils/harness.js";
import type { Armed } from "./utils/hostileCheckout.js";
import { armCheckout, ranIn, runPlainGit, scratchGitEnv } from "./utils/hostileCheckout.js";

// A mounted checkout is another repository's content: its own git config can name programs (fsmonitor, hooks, a gpg
// program). validate_bundle runs provenance git inside it under the engine's trust for that checkout; none of them
// may run. Every marker is written OUTSIDE the project, and a control shows plain git in an identical copy of the
// checkout DOES write each one. The environment is scratch: no host git config, file transport only.

const NOW = "2030-01-01T00:00:00Z";

/** A concept with `generated.at` and no recorded digest: the provenance lint asks git for the file's history. */
const STAMPED =
	"---\ntype: Decision\ntitle: Stamped\ndescription: Asks git.\nstatus: stable\ngenerated: { by: human:jsmith@acme, at: 2020-01-01T00:00:00Z }\n---\n\n# Stamped\n\nBody.\n";

/** The mounted set with `infra` on the software-project profile, holding {@link STAMPED}, its checkout armed as `which` says. */
const armed = (which: ReadonlyArray<Armed>) =>
	Effect.gen(function* () {
		yield* scratchGitEnv;
		const root = yield* copyMountedSetProject();
		const checkout = join(root, "mounts", "knowledge");
		const config = join(checkout, "infra", "okfit.toml");
		writeFileSync(config, readFileSync(config, "utf8").replace('profile = "none"', 'profile = "software-project"'));
		writeFileSync(join(checkout, "infra", "decisions", "stamped.md"), STAMPED);
		const markers = join(dirname(root), "markers");
		armCheckout(checkout, markers, which);
		// Control: plain git in an identical copy runs every armed program, so a quiet run below means something.
		cpSync(checkout, join(dirname(root), "control"), { recursive: true });
		runPlainGit(join(dirname(root), "control"));
		assert.deepStrictEqual(ranIn(markers), [...which].toSorted(), "plain git must run every armed program");
		rmSync(markers, { recursive: true });
		assert.isFalse(existsSync(markers));
		return { root, markers };
	});

describe("validate_bundle on a mounted checkout whose own git config is armed", () => {
	it.effect(
		"refuses a checkout whose config names an fsmonitor or a gpg program, and runs neither",
		() =>
			Effect.gen(function* () {
				const { root, markers } = yield* armed(["fsmonitor", "hook", "gpg"]);
				const harness = yield* makeHarness(root);
				yield* harness.initialize;
				for (const args of [{ bundle: "infra" }, { all: true }]) {
					const result = yield* harness.callTool("validate_bundle", { ...args, now: NOW });
					const label = JSON.stringify(args);
					// The engine reached the checkout's git config and refused to run git under it.
					assert.isTrue(result.isError, label);
					const text = result.content[0]?.text ?? "";
					assert.include(text, "core.fsmonitor", label);
					assert.include(text, "gpg.program", label);
					assert.deepStrictEqual(ranIn(markers), [], `an armed program ran for ${label}`);
				}
			}).pipe(Effect.scoped),
		30_000,
	);

	it.effect(
		"reads a checkout whose config names only a hooks path, runs its history query, and runs no hook",
		() =>
			Effect.gen(function* () {
				const { root, markers } = yield* armed(["hook"]);
				const harness = yield* makeHarness(root);
				yield* harness.initialize;
				for (const args of [{ bundle: "infra" }, { all: true }]) {
					const result = yield* harness.callTool("validate_bundle", { ...args, now: NOW });
					const label = JSON.stringify(args);
					assert.notOk(result.isError, result.content[0]?.text);
					const diagnostics = (
						result.structuredContent as { diagnostics: ReadonlyArray<{ code: string; file: string; bundle?: string }> }
					).diagnostics;
					// Git ran in the checkout: the history query is what produces this finding.
					assert.isTrue(
						diagnostics.some(
							(d) => d.code === "generated-at-drift" && d.file === "decisions/stamped.md" && d.bundle === "infra",
						),
						label,
					);
					assert.deepStrictEqual(ranIn(markers), [], `a hook ran for ${label}`);
				}
			}).pipe(Effect.scoped),
		30_000,
	);
});
