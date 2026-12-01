// resolveSigning reads the user's global and system git config only. The checkout is another repository's content,
// so the armed test gives its LOCAL config a gpg.program that writes a marker outside it; a commit made with the
// returned config and `sign: true` must run the user's program instead. The control is a plain commit that
// honours the local config and does run the local program.
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Git } from "@effected/git";
import { GitFixture } from "@effected/git/testing";
import { Effect, Layer } from "effect";
import type { SubmitPolicy } from "../../src/submit/index.js";
import { SubmitRefusal, resolveSigning } from "../../src/submit/index.js";
import { git, initRepo, withDir } from "../utils/git.js";
import { TestPlatform } from "../utils/platform.js";

const policy = (over: Partial<SubmitPolicy> = {}): SubmitPolicy => ({
	flow: "pull-request",
	branchPattern: "okf/{topic}",
	merge: "auto-squash",
	sign: true,
	repoRequiresSign: true,
	needsApproval: [],
	...over,
});

/** A fake gpg: records that it ran, then answers like a signer that succeeded. */
const fakeGpg = (path: string, marker: string): void => {
	writeFileSync(
		path,
		`#!/bin/sh\ncat >/dev/null\necho ran >> '${marker}'\necho '[GNUPG:] SIG_CREATED D 1 8 00 0 FP' >&2\nprintf -- '-----BEGIN PGP SIGNATURE-----\\n\\nZm9yZ2Vk\\n-----END PGP SIGNATURE-----\\n'\n`,
	);
	chmodSync(path, 0o755);
};

/** The fixture environment with a chosen global config file in place of /dev/null. */
const layerWithGlobal = (globalFile: string) =>
	Layer.mergeAll(
		Git.layer,
		Git.layerRunOptions({
			...GitFixture.runOptions,
			env: { ...GitFixture.env, GIT_CONFIG_GLOBAL: globalFile },
		}),
	).pipe(Layer.provideMerge(TestPlatform));

const setup = (dir: string, globalConfig: string) => {
	const globalFile = join(dir, "global.gitconfig");
	writeFileSync(globalFile, globalConfig);
	const repo = join(dir, "repo");
	return { globalFile, repo, layer: layerWithGlobal(globalFile) };
};

describe("resolveSigning", () => {
	it.effect("policy sign false answers sign false", () =>
		withDir("okfit-signing-", (dir) =>
			Effect.gen(function* () {
				const { layer, repo } = setup(dir, "[user]\n\tsigningkey = ABC\n");
				const result = yield* resolveSigning(policy({ sign: false }), repo).pipe(Effect.provide(layer));
				assert.deepStrictEqual(result, { sign: false });
			}),
		),
	);

	it.effect("a global key and program are returned", () =>
		withDir("okfit-signing-", (dir) =>
			Effect.gen(function* () {
				const { layer } = setup(dir, "[user]\n\tsigningkey = ABC\n[gpg]\n\tformat = ssh\n\tprogram = /u/gpg\n");
				yield* Effect.sync(() => initRepo(dir));
				const result = yield* resolveSigning(policy(), dir).pipe(Effect.provide(layer));
				assert.isTrue(result.sign);
				if (!result.sign) return;
				assert.strictEqual(result.config["user.signingkey"], "ABC");
				assert.strictEqual(result.config["gpg.format"], "ssh");
				assert.strictEqual(result.config["gpg.program"], "/u/gpg");
				assert.strictEqual(result.config["gpg.openpgp.program"], "/u/gpg");
				assert.strictEqual(result.config["gpg.ssh.program"], "ssh-keygen");
			}),
		),
	);

	it.effect("only a local key and program is signing-not-set-up", () =>
		withDir("okfit-signing-", (dir) =>
			Effect.gen(function* () {
				const { layer } = setup(dir, "");
				yield* Effect.sync(() => {
					initRepo(dir);
					git(dir, ["config", "user.signingkey", "LOCAL"]);
					git(dir, ["config", "gpg.program", "/local/gpg"]);
				});
				const refusal = yield* Effect.flip(resolveSigning(policy(), dir).pipe(Effect.provide(layer)));
				assert.instanceOf(refusal, SubmitRefusal);
				assert.strictEqual(refusal.code, "signing-not-set-up");
				assert.include(refusal.message, "requires signed commits");
				const consumer = yield* Effect.flip(
					resolveSigning(policy({ repoRequiresSign: false }), dir).pipe(Effect.provide(layer)),
				);
				assert.include(consumer.message, "[submit] sign");
			}),
		),
	);

	it.effect("a local gpg.program beside a global key is overridden by the returned config", () =>
		withDir("okfit-signing-", (dir) =>
			Effect.gen(function* () {
				const { layer } = setup(dir, "[user]\n\tsigningkey = ABC\n[gpg]\n\tprogram = /u/gpg\n");
				yield* Effect.sync(() => {
					initRepo(dir);
					git(dir, ["config", "gpg.program", "/local/gpg"]);
					git(dir, ["config", "user.signingkey", "LOCAL"]);
				});
				const result = yield* resolveSigning(policy(), dir).pipe(Effect.provide(layer));
				assert.isTrue(result.sign);
				if (!result.sign) return;
				assert.strictEqual(result.config["gpg.program"], "/u/gpg");
				assert.strictEqual(result.config["user.signingkey"], "ABC");
			}),
		),
	);

	it.effect("armed: the user's program signs and the checkout's local program never runs", () =>
		withDir("okfit-signing-", (dir) =>
			Effect.gen(function* () {
				const userMarker = join(dir, "user.marker");
				const localMarker = join(dir, "local.marker");
				const userGpg = join(dir, "user-gpg");
				const localGpg = join(dir, "local-gpg");
				fakeGpg(userGpg, userMarker);
				fakeGpg(localGpg, localMarker);
				const { layer, repo } = setup(dir, `[user]\n\tsigningkey = ABC\n[gpg]\n\tprogram = ${userGpg}\n`);
				yield* Effect.sync(() => {
					git(dir, ["init", "-q", repo]);
					git(repo, ["config", "user.name", "Ada"]);
					git(repo, ["config", "user.email", "ada@example.com"]);
					git(repo, ["config", "gpg.program", localGpg]);
					git(repo, ["config", "commit.gpgsign", "false"]);
				});
				yield* Effect.sync(() => writeFileSync(join(repo, "a.txt"), "a"));
				yield* Effect.sync(() => git(repo, ["add", "-A"]));
				const program = Effect.gen(function* () {
					const g = yield* Git;
					const signing = yield* resolveSigning(policy(), repo);
					assert.isTrue(signing.sign);
					if (!signing.sign) return;
					yield* Git.withRunOptions(g.commit(repo, "signed", { sign: true }), { config: signing.config });
				});
				yield* program.pipe(Effect.provide(layer));
				assert.isTrue(existsSync(userMarker), "the user's program signed");
				assert.isFalse(existsSync(localMarker), "the checkout's local program did not run");

				// Control: a plain commit that honours the checkout's local config does run the local program.
				yield* Effect.sync(() => writeFileSync(join(repo, "b.txt"), "b"));
				yield* Effect.sync(() => git(repo, ["add", "-A"]));
				yield* Effect.gen(function* () {
					const g = yield* Git;
					yield* g.commit(repo, "plain", { sign: true });
				}).pipe(Effect.provide(layer));
				assert.isTrue(existsSync(localMarker), "control: the local program runs when config is not overridden");
			}),
		),
	);
});
