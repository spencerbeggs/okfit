import type { GitConfigScope } from "@effected/git";
import { Git } from "@effected/git";
import { Effect, Option } from "effect";
import type { SubmitPolicy } from "./policy.js";
import { SubmitRefusal } from "./policy.js";

/**
 * How a submit's commit is signed: not at all, or with this git config (as `-c` entries, for
 * `Git.withRunOptions({ config })`) together with `sign: true` on `Git.commit`.
 *
 * @public
 */
export type Signing =
	| { readonly sign: false }
	| { readonly sign: true; readonly config: Readonly<Record<string, string>> };

/** Scopes read for signing: the user's and the machine's, never the checkout's own (it is another repository's content). */
const USER_SCOPES: ReadonlyArray<GitConfigScope> = ["global", "system"];

/**
 * Keys whose value is a program git runs. When no user scope sets one the git default is pinned, so a program named
 * by the checkout's own `.git/config` cannot fill the gap.
 */
const PROGRAM_DEFAULTS: Readonly<Record<string, string>> = {
	"gpg.format": "openpgp",
	"gpg.program": "gpg",
	"gpg.ssh.program": "ssh-keygen",
	"gpg.x509.program": "gpgsm",
};

const userValue = (cwd: string, key: string) =>
	Effect.gen(function* () {
		const git = yield* Git;
		for (const scope of USER_SCOPES) {
			const value = yield* git.configGet(cwd, key, { scope });
			if (Option.isSome(value) && value.value !== "") return value;
		}
		return Option.none<string>();
	});

/**
 * Resolve how the commits of a submit are signed, from the user's global then system git config only; the
 * checkout's own config is never read, so its `gpg.program` or `user.signingkey` cannot choose what runs.
 *
 * @remarks
 * With `policy.sign` false the answer is `{ sign: false }` and no config is read. Otherwise the returned config
 * holds `user.signingkey` and the `gpg.*` keys (a key no user scope sets gets git's default for the program keys, so
 * the checkout's local value is overridden). `commit.gpgsign` is not part of it: the caller passes `sign: true` to
 * `Git.commit`, which signs whatever the config says. A git failure while reading config is a defect.
 *
 * @public
 */
export const resolveSigning = (policy: SubmitPolicy, cwd: string): Effect.Effect<Signing, SubmitRefusal, Git> =>
	Effect.gen(function* () {
		if (!policy.sign) return { sign: false } as const;
		const key = yield* userValue(cwd, "user.signingkey");
		if (Option.isNone(key)) {
			const why = policy.repoRequiresSign ? "this repository requires signed commits" : "[submit] sign is set";
			return yield* new SubmitRefusal({
				checkout: cwd,
				code: "signing-not-set-up",
				message: `${why}, but no signing key is set up: set user.signingkey in your global git config (git config --global user.signingkey <key>); a checkout's own git config is never used for signing`,
			});
		}
		const config: Record<string, string> = { "user.signingkey": key.value };
		for (const [name, fallback] of Object.entries(PROGRAM_DEFAULTS)) {
			const value = yield* userValue(cwd, name);
			config[name] = Option.getOrElse(value, () => fallback);
		}
		// gpg.openpgp.program is git's alias of gpg.program and wins over it, so it follows the resolved gpg.program.
		const openpgp = yield* userValue(cwd, "gpg.openpgp.program");
		config["gpg.openpgp.program"] = Option.getOrElse(openpgp, () => config["gpg.program"] ?? "gpg");
		return { sign: true, config } as const;
	}).pipe(
		Effect.catchTags({
			GitCommandError: Effect.die,
			NotARepositoryError: Effect.die,
			UnknownRefError: Effect.die,
		}),
	);
