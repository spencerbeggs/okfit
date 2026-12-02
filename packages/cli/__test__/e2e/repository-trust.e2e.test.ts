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
			assert.notStrictEqual(human.exitCode, 0, `${human.stdout}${human.stderr}`);
			assert.include(human.stderr, "example.invalid");
			assert.include(human.stderr, "which okfit will not run git under");
			const json = yield* run(sandbox, ["validate", "--bundle", "theirs", "--format", "json"]);
			assert.notStrictEqual(json.exitCode, 0);
			assert.include(`${json.stdout}${json.stderr}`, "example.invalid");
			for (const result of [human, json]) {
				assert.notInclude(`${result.stdout}${result.stderr}`, TOKEN, "the credential never prints");
				assert.notInclude(`${result.stdout}${result.stderr}`, "git config --list", "the kit's own text never prints");
			}
		}),
	);
});
