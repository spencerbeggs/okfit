// `okfit bundles submit` against the built bin: the usage refusals, and a refusal reached through the real engine over a
// `file://` remote (the CLI never lets a submit push to a local repository). Every run is `--check` or refused before
// the token is asked for, so nothing here reaches the network or `gh`.

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { SubmitEnvelope } from "../../src/render/submit.js";
import { makeRemote } from "../utils/remotes.js";
import { makeSandbox } from "./utils/fixtures.js";
import { git, run } from "./utils/mounts.js";
import { OWN_CONFIG, note } from "./utils/set.js";

describe("okfit bundles submit", () => {
	it.effect("refuses a missing --topic, a bad slug and a missing --title with exit 64, and names the fix", () =>
		Effect.gen(function* () {
			const sandbox = yield* Effect.promise(() => makeSandbox("okfit-submit-"));
			const cases: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
				[["--title", "T"], "--topic"],
				[["--topic", "fix-a"], "--title"],
				[["--topic", "Fix A", "--title", "T"], "not a slug"],
				[["--topic", "Fix A", "--check"], "not a slug"],
			];
			for (const [args, text] of cases) {
				const result = yield* run(sandbox, ["bundles", "submit", ...args]);
				assert.strictEqual(result.exitCode, 64, `${args.join(" ")}: ${result.stdout}${result.stderr}`);
				assert.include(result.stderr, text);
				assert.strictEqual(result.stdout, "");
			}
		}),
	);

	it.effect("a checkout over a file:// remote is refused (exit 64), as a line and as one JSON document", () =>
		Effect.gen(function* () {
			const sandbox = yield* Effect.promise(() => makeSandbox("okfit-submit-"));
			const remote = yield* makeRemote(
				join(dirname(sandbox.cwd), "remotes"),
				{
					"okfit.toml": '[bundle_set]\ndiscover = ["*/okfit.toml"]\n\n[contribute]\n',
					"alpha/okfit.toml": OWN_CONFIG,
					"alpha/index.md": "# Index\n",
					"alpha/a.md": note(),
				},
				{ name: "kb" },
			);
			yield* Effect.promise(async () => {
				await writeFile(
					join(sandbox.cwd, "okfit.toml"),
					`repo = "acme/app"\n\n[checkouts.kb]\nrepo = "acme/kb"\nurl = "${remote.url}"\npath = "kb"\nkind = "clone"\naccess = "read-write"\n`,
				);
				await writeFile(join(sandbox.cwd, ".gitignore"), "kb/\n");
				git(sandbox.cwd, ["init", "-q", "-b", "main"]);
				git(sandbox.cwd, ["add", "-A"]);
				git(sandbox.cwd, ["commit", "-qm", "consumer"]);
			});
			const mounted = yield* run(sandbox, ["bundles", "mount"]);
			assert.strictEqual(mounted.exitCode, 0, mounted.stderr);
			yield* Effect.promise(async () => {
				await mkdir(join(sandbox.cwd, "kb", "alpha"), { recursive: true });
				await writeFile(join(sandbox.cwd, "kb", "alpha", "a.md"), note("\n\nMore."));
			});

			const human = yield* run(sandbox, ["bundles", "submit", "--check"]);
			assert.strictEqual(human.exitCode, 64, `${human.stdout}${human.stderr}`);
			assert.match(human.stdout, /^kb: refused \([a-z-]+\): .+\n$/);

			const json = yield* run(sandbox, ["bundles", "submit", "kb", "--check", "--format", "json"]);
			assert.strictEqual(json.exitCode, 64, `${json.stdout}${json.stderr}`);
			const envelope = Schema.decodeUnknownSync(SubmitEnvelope)(JSON.parse(json.stdout));
			assert.strictEqual(envelope.schema, "okfit.bundles.submit/1");
			assert.strictEqual(envelope.outcomes.length, 1);
			assert.strictEqual(envelope.outcomes[0]?.checkout, "kb");
			assert.strictEqual(envelope.outcomes[0]?.outcome, "refused");
			assert.strictEqual(envelope.outcomes[0]?.code, "local-remote");
		}),
	);
});
