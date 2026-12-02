import type { Git } from "@effected/git";
import type { GitHubClient } from "@effected/github";
import type { AppDirs } from "@effected/xdg";
import type { Context, FileSystem, Path, Redacted } from "effect";
import { Effect, Layer, Option, Result } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { ContextCheckout, ContextSubmit } from "../config/contextBundles.js";
import type { BundleSet, CheckoutEntry } from "../config/set.js";
import { refusedConfigKeys } from "../mounts/plumbing.js";
import { inCheckout as untrusted } from "./edits.js";
import { followedOffline } from "./followed.js";
import { SubmitGitHub, resolveToken } from "./github.js";
import type { SubmitPolicy } from "./policy.js";
import { policyOf } from "./policy.js";
import { readRules } from "./rules.js";

/** What {@link contributionRules} may be tuned with. @public */
export interface ContributionRulesOptions {
	/** A token to use before the environment and `gh`; a test injects one so nothing is asked. */
	readonly token?: Option.Option<Redacted.Redacted<string>>;
	/** How long one rules read may take (default 2000): `context` stays fast with no network. */
	readonly timeoutMillis?: number;
	/** The one deadline for the whole pass (default 4000): a checkout not finished by then gets no `submit`. */
	readonly deadlineMillis?: number;
}

/** Bound on the token lookup alone (`gh auth token` may be slow). */
const TOKEN_MILLIS = 2500;

/** The shared deadline for the whole pass: under the session hook's 10 s timeout, with room for the rest of `context`. */
const DEADLINE_MILLIS = 4000;

/**
 * Adds each writable checkout's contribution rules to the checkouts `context` lists: a managed, present, read-write
 * checkout whose repository declares `[contribute]` gets `submit` (flow, signing, whether GitHub's live rules were read,
 * and the mismatches). Every problem leaves the field off, or `rules: "not-checked"`; it never fails.
 *
 * @remarks
 * Only a checkout the list reports `present` and not `blocked` is touched; the pass shares one deadline, and a checkout
 * not finished by it gets no field while the finished ones keep theirs. Nothing is written inside any checkout. The followed branch is the declared one, else what the checkout holds on disk
 * (never the remote), read under the submit's untrusted git options and only after the checkout's own git config
 * passes. The token is resolved once, from the ambient environment or `gh`, and a missing one is `not-checked`.
 *
 * @public
 */
export const contributionRules = (
	set: BundleSet,
	checkouts: ReadonlyArray<ContextCheckout>,
	options: ContributionRulesOptions = {},
): Effect.Effect<
	ReadonlyArray<ContextCheckout>,
	never,
	SubmitGitHub | Git | AppDirs | FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> =>
	Effect.gen(function* () {
		const access = yield* SubmitGitHub;
		const candidates = checkouts.flatMap((listed) => {
			if (listed.state !== "present" || listed.blocked !== undefined) return [];
			const entry = set.checkouts.find((candidate) => candidate.name === listed.name);
			if (entry === undefined) return [];
			const decided = policyOf(entry, set.config);
			return Result.isSuccess(decided) ? [{ entry, policy: decided.success }] : [];
		});
		if (candidates.length === 0) return checkouts;

		// Each checkout records its answer as it finishes, so the deadline keeps what is done.
		const byName = new Map<string, ContextSubmit>();

		const pass = Effect.gen(function* () {
			const token = yield* resolveToken(options.token ?? Option.none()).pipe(
				Effect.timeoutOption(TOKEN_MILLIS),
				Effect.map(Option.some),
				Effect.map(Option.flatten),
				Effect.catch(() => Effect.succeed(Option.none<Redacted.Redacted<string>>())),
			);
			const services = Option.isSome(token)
				? yield* Layer.build(access.connect(token.value)).pipe(
						Effect.map(Option.some),
						Effect.orElseSucceed(() => Option.none<Context.Context<GitHubClient>>()),
					)
				: Option.none<Context.Context<GitHubClient>>();

			const one = ({ entry, policy }: { readonly entry: CheckoutEntry; readonly policy: SubmitPolicy }) =>
				Effect.gen(function* () {
					const dir = entry.real ?? entry.path;
					const keys = yield* refusedConfigKeys(dir).pipe(untrusted);
					if (keys.length > 0) return Option.none<ContextSubmit>();
					const followed = yield* followedOffline(entry, dir);
					const base = { flow: policy.flow, sign: policy.sign };
					const notChecked: ContextSubmit = { ...base, rules: "not-checked", mismatches: [] };
					if (Option.isNone(followed) || Option.isNone(services)) return Option.some(notChecked);
					const check = yield* readRules(entry.repo, followed.value, {
						policy,
						...(options.timeoutMillis === undefined ? {} : { timeoutMillis: options.timeoutMillis }),
					}).pipe(Effect.provideContext(services.value));
					return Option.some<ContextSubmit>(
						check._tag === "Checked"
							? { ...base, rules: "checked", mismatches: check.mismatches.map((mismatch) => mismatch.message) }
							: notChecked,
					);
				}).pipe(
					Effect.catch(() => Effect.succeed(Option.none<ContextSubmit>())),
					Effect.catchDefect(() => Effect.succeed(Option.none<ContextSubmit>())),
					Effect.tap((submit) =>
						Effect.sync(() => {
							if (Option.isSome(submit)) byName.set(entry.name, submit.value);
						}),
					),
				);

			yield* Effect.forEach(candidates, one, { concurrency: 4, discard: true });
		});

		yield* pass.pipe(Effect.timeoutOption(options.deadlineMillis ?? DEADLINE_MILLIS));
		return checkouts.map((checkout) => {
			const submit = byName.get(checkout.name);
			return submit === undefined ? checkout : { ...checkout, submit };
		});
	}).pipe(
		Effect.scoped,
		Effect.catch(() => Effect.succeed(checkouts)),
		Effect.catchDefect(() => Effect.succeed(checkouts)),
	);
