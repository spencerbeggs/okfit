/**
 * @module-tag e2e
 */

// The built bin over a bundle in a declared checkout whose own git config holds a key the kit's untrusted mode refuses,
// one whose name carries a credential (`url.https://alice:<token>@host/.insteadof`). The run fails, naming the key with
// the credential redacted; the token never reaches stdout or stderr, as a line or as a JSON envelope. The consumer's
// own bundle beside it, read in the pin form, validates (the control).

import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeSandbox, writeSeedInto } from "./utils/fixtures.js";
import { git, run } from "./utils/mounts.js";
import { note } from "./utils/set.js";

const TOKEN = "SECRETTOKEN0123";
const PROJECT =
	'[bundles.own]\npath = "own"\n[bundles.theirs]\npath = "co/pa/kb"\n[checkouts.pa]\nrepo = "o/pa"\npath = "co/pa"\nkind = "path"\n';
const OWN = '[bundle]\npath = "."\nprofile = "none"\n';
/** A stamped concept with no body digest: validate walks its git history to check `generated.at`. */
const STAMPED = note("generated:\n  by: human:ada\n  at: 2026-01-01T00:00:00Z\n");

describe("a refused repository config never prints a credential", () => {
	it.effect("validate names the refused key redacted, as a line and as JSON; the consumer's bundle validates", () =>
		Effect.gen(function* () {
			const sandbox = yield* Effect.promise(() => makeSandbox("okfit-trust-"));
			yield* Effect.promise(() =>
				writeSeedInto(sandbox.cwd, {
					"okfit.toml": PROJECT,
					".gitignore": "co/\n",
					"own/okfit.toml": OWN,
					"own/index.md": "# Index\n",
					"own/idea.md": STAMPED,
					"co/pa/kb/okfit.toml": OWN,
					"co/pa/kb/index.md": "# Index\n",
					"co/pa/kb/idea.md": STAMPED,
				}),
			);
			for (const repo of [sandbox.cwd, join(sandbox.cwd, "co", "pa")]) {
				git(repo, ["init", "-q", "-b", "main"]);
				git(repo, ["add", "-A"]);
				git(repo, ["commit", "-qm", "seed"]);
			}
			git(join(sandbox.cwd, "co", "pa"), [
				"config",
				"--local",
				`url.https://alice:${TOKEN}@example.invalid/.insteadof`,
				"x",
			]);
			// The consumer's own repository carries a key the strict list refuses and the pin form reads.
			git(sandbox.cwd, ["config", "--local", "commit.template", ".gitmessage"]);

			const control = yield* run(sandbox, ["validate", "--bundle", "own"]);
			assert.strictEqual(control.exitCode, 0, `${control.stdout}${control.stderr}`);

			const human = yield* run(sandbox, ["validate", "--bundle", "theirs"]);
			// The refusal is that bundle's finding (exit 1), not a failed run (exit 3).
			assert.strictEqual(human.exitCode, 1, `${human.stdout}${human.stderr}`);
			assert.include(`${human.stdout}${human.stderr}`, "example.invalid");
			assert.include(`${human.stdout}${human.stderr}`, "which okfit will not run git under");
			const json = yield* run(sandbox, ["validate", "--bundle", "theirs", "--format", "json"]);
			assert.strictEqual(json.exitCode, 1);
			assert.include(`${json.stdout}${json.stderr}`, "example.invalid");
			// Over the whole set the consumer's own bundle still reports beside the refused checkout.
			const all = yield* run(sandbox, ["validate", "--format", "json"]);
			assert.strictEqual(all.exitCode, 1, `${all.stdout}${all.stderr}`);
			const names = (JSON.parse(all.stdout) as { bundles: ReadonlyArray<{ name: string }> }).bundles.map((b) => b.name);
			assert.includeMembers(names, ["own", "theirs"]);
			for (const result of [human, json]) {
				assert.notInclude(`${result.stdout}${result.stderr}`, TOKEN, "the credential never prints");
				assert.notInclude(`${result.stdout}${result.stderr}`, "git config --list", "the kit's own text never prints");
			}
		}),
	);
});

// `okfit init` self-validates what it wrote. Over an existing bundle whose committed concept carries a repository
// `resource`, that validate runs git in the bundle's repository, so its trust comes from where the boundary step placed
// the bundle: the consumer's own repository reads its config in the pin form (a local `commit.template` is fine); a
// bundle in a declared checkout stays strict, and the same key there is refused.
const RESOURCE_NOTE = note("resource: ../../src/a.ts\n");

describe("okfit init's self-validate runs under the trust its placement gives", () => {
	it.effect("in the consumer's own repository, a local commit.template does not refuse the run", () =>
		Effect.gen(function* () {
			const sandbox = yield* Effect.promise(() => makeSandbox("okfit-init-trust-"));
			yield* Effect.promise(() =>
				writeSeedInto(sandbox.cwd, { "okf/modules/x.md": RESOURCE_NOTE, "src/a.ts": "export {};\n" }),
			);
			git(sandbox.cwd, ["init", "-q", "-b", "main"]);
			git(sandbox.cwd, ["add", "-A"]);
			git(sandbox.cwd, ["commit", "-qm", "seed"]);
			git(sandbox.cwd, ["config", "--local", "commit.template", ".gitmessage"]);

			const result = yield* run(sandbox, ["init", "--agent", "--profile", "none"]);
			assert.include(result.stdout, "Initialized", `${result.stdout}${result.stderr}`);
			assert.notInclude(result.stderr, "which okfit will not run git under");
			assert.strictEqual(result.exitCode, 0, `${result.stdout}${result.stderr}`);
		}),
	);

	it.effect("in a declared checkout, the same key is still refused", () =>
		Effect.gen(function* () {
			const sandbox = yield* Effect.promise(() => makeSandbox("okfit-init-trust-"));
			const checkout = join(sandbox.cwd, "co", "pa");
			yield* Effect.promise(() =>
				writeSeedInto(sandbox.cwd, {
					"ext.toml":
						'[bundle]\npath = "co/pa/kb"\nprofile = "none"\n[checkouts.pa]\nrepo = "o/pa"\npath = "co/pa"\nkind = "path"\naccess = "read-write"\n',
					".gitignore": "co/\n",
					"co/pa/kb/modules/x.md": RESOURCE_NOTE,
					"co/pa/src/a.ts": "export {};\n",
				}),
			);
			for (const repo of [sandbox.cwd, checkout]) {
				git(repo, ["init", "-q", "-b", "main"]);
				git(repo, ["add", "-A"]);
				git(repo, ["commit", "-qm", "seed"]);
			}
			git(checkout, ["config", "--local", "commit.template", ".gitmessage"]);

			const result = yield* run(sandbox, ["init", "--agent", "--config", "ext.toml"]);
			assert.include(result.stdout, "Initialized", `${result.stdout}${result.stderr}`);
			assert.strictEqual(result.exitCode, 3, `${result.stdout}${result.stderr}`);
			assert.include(result.stderr, "which okfit will not run git under");
		}),
	);
});
