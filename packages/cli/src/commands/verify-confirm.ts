import { CliInteractive } from "@effected/cli-kit";
import { CliUi, Confirm } from "@effected/cli-kit/ui";
import type { OkfitConfig } from "@okfit/core";
import type { ChangeSince } from "@okfit/engine";
import { changeSince, inspectDrift } from "@okfit/engine";
import type { DriftReason } from "@okfit/profiles";
import { Derivation } from "@okfit/profiles";
import type { DateTime } from "effect";
import { Console, Effect } from "effect";

const REASON_TEXT = {
	"content-changed": "its content has changed since it was verified",
	unbound: "no integrity binding records what was verified",
	"entry-superseded": "a later verification is not the one its integrity binding covers",
	"actor-not-allowed": "its verifier is not in [actors].humans",
	"content-unhashable": "its content cannot be hashed (a frontmatter value holds an unpaired surrogate)",
	"verified-before-change": "it was verified before its last change",
} as const satisfies Record<DriftReason, string>;

/**
 * An interactive single-id `okfit verify <id>` on a drifted concept shows what
 * changed since the verification was bound and asks `Re-verify <id>?` before
 * `runVerify` writes anything. Resolves to `false` when the person declines
 * (the caller exits 0 with nothing written) and to `true` for everything else:
 * not drifted, not interactive, `--no-diff`, `--dry-run`, or a prompt that
 * cannot mount (a pipe never blocks).
 *
 * The gate is `CliInteractive`, the same audience and terminal decision
 * `syncWithConfirm` uses: a person on a terminal, never the agent or CI
 * audience, never a pipe, and never `--format json` (the caller narrows that
 * before it gets here). A drifted concept in those runs still reports its
 * reason through `VerifyResult.priorDrift` (JSON `prior_integrity`).
 *
 * A concept whose `status` is outside the vocabulary fails with `VerifyStatusUnknownError` before any
 * patch or prompt, unless `status` (`--stable`/`--draft`) replaces it.
 *
 * An unlisted human (`[actors].humans`) fails with `HumanActorNotAllowedError` before any
 * patch or prompt is shown.
 *
 * A git failure reading the history degrades to a note and still asks: the
 * person can re-verify without the patch.
 */
export const confirmReverify = (options: {
	readonly id: string;
	readonly bundleRoot: string;
	readonly projectRoot: string;
	readonly config: OkfitConfig;
	readonly now: DateTime.Utc;
	/** The clock when `now` is a backdated `--at`; tells a future `generated.at` from one only later than `--at`. */
	readonly clock?: DateTime.Utc;
	readonly noDiff: boolean;
	readonly dryRun: boolean;
	/** `--stable` or `--draft`: the write replaces the status, so an unknown one is no reason to refuse. */
	readonly status?: "stable" | "draft";
}) =>
	Effect.gen(function* () {
		if (options.noDiff || options.dryRun || !(yield* CliInteractive)) return true;
		// A human the allow-list refuses fails here, before any patch or prompt is shown.
		yield* Derivation.verifier({ cwd: options.projectRoot, config: options.config });
		const inspection = yield* inspectDrift({
			id: options.id,
			bundleRoot: options.bundleRoot,
			config: options.config,
			now: options.now,
			...(options.clock === undefined ? {} : { clock: options.clock }),
			// OKF 0.3 5.4: inspectDrift refuses an unknown status exactly as the write would, before any diff or prompt.
			...(options.status === undefined ? {} : { status: options.status }),
		});
		if (inspection.drift === null) return true;
		const change: ChangeSince | undefined =
			inspection.drift === "unbound" || inspection.boundAt === undefined
				? ({ _tag: "no-baseline", reason: "unbound" } satisfies ChangeSince)
				: yield* changeSince({ file: inspection.absolutePath, at: inspection.boundAt }).pipe(
						Effect.catchTags({
							GitCommandError: () => Effect.succeed(undefined),
							RepositoryConfigRefusedError: () => Effect.succeed(undefined),
						}),
					);
		yield* Console.log(`${inspection.id}: ${REASON_TEXT[inspection.drift]}`);
		if (change === undefined) yield* Console.log("could not read git history to show what changed");
		else if (change._tag === "no-baseline") yield* Console.log(`no baseline to compare: ${change.reason}`);
		else {
			yield* Console.log(`changed since ${change.baseline}:`);
			yield* Console.log(change.patch.length === 0 ? "(no textual difference)" : change.patch.replace(/\n$/, ""));
		}
		const answer = yield* CliUi.prompt(Confirm.screen({ message: `Re-verify ${inspection.id}?`, initial: false })).pipe(
			Effect.catchTag("NotInteractive", () => Effect.succeed(undefined)),
		);
		return answer === undefined || answer.confirmed;
	});
