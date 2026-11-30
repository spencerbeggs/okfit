import { assert, describe, it } from "@effect/vitest";
import { BundleSetConfigError } from "@okfit/engine";
import { Option, Schema } from "effect";
import {
	BundlesAddEnvelope,
	bundlesAddCommand,
	bundlesCommand,
	bundlesMountCommand,
	bundlesUpdateCommand,
	hintFor,
	mergeFresh,
} from "../../src/commands/bundles.js";
import { checkoutReport, gitState } from "../utils/bundles.js";
import { nameOf } from "../utils/params.js";

/** `Command`'s public interface declares no `config` member; every real command carries one at runtime. */
const configOf = (
	command: unknown,
): { readonly arguments: ReadonlyArray<unknown>; readonly flags: ReadonlyArray<unknown> } =>
	(
		command as {
			readonly config: { readonly arguments: ReadonlyArray<unknown>; readonly flags: ReadonlyArray<unknown> };
		}
	).config;

describe("bundlesCommand", () => {
	it("is named bundles with mount and update beneath it", () => {
		assert.strictEqual(bundlesCommand.name, "bundles");
		assert.deepStrictEqual(
			bundlesCommand.subcommands.flatMap((group) => group.commands.map((command) => command.name)),
			["add", "mount", "update"],
		);
	});

	it("takes names, and root/config/no-local/fetch: no --bundle, since these commands act on checkouts", () => {
		const config = configOf(bundlesCommand);
		assert.deepStrictEqual(
			config.arguments.map((argument) => nameOf(argument)),
			["name"],
		);
		assert.deepStrictEqual(
			config.flags.map((flag) => nameOf(flag)),
			["root", "config", "no-local", "fetch"],
		);
	});

	it("mount and update take names and no --fetch (they always fetch what they need)", () => {
		for (const command of [bundlesMountCommand, bundlesUpdateCommand]) {
			const config = configOf(command);
			assert.deepStrictEqual(
				config.arguments.map((argument) => nameOf(argument)),
				["name"],
			);
			assert.deepStrictEqual(
				config.flags.map((flag) => nameOf(flag)),
				["root", "config", "no-local"],
			);
		}
	});

	it("each help says what the command changes and what it never does", () => {
		assert.include(bundlesCommand.description ?? "", "changes nothing");
		assert.include(bundlesCommand.description ?? "", "no network command unless --fetch");
		// the bare command is the list, and a checkout named like a subcommand is reached after `--`
		assert.include(bundlesCommand.description ?? "", "bare `okfit bundles [--fetch] [<name>...]` is the list");
		assert.include(bundlesCommand.description ?? "", "`okfit bundles -- <name>`");
		assert.include(bundlesMountCommand.description ?? "", "never moves a pin");
		assert.include(bundlesMountCommand.description ?? "", "never discarded");
		assert.include(bundlesUpdateCommand.description ?? "", "staged");
		assert.include(bundlesUpdateCommand.description ?? "", "never committed");
		assert.include(bundlesUpdateCommand.description ?? "", "never discarded");
		for (const command of [bundlesMountCommand, bundlesUpdateCommand]) {
			assert.include(command.description ?? "", 'kind = "submodule" or "clone"');
		}
	});
});

describe("mergeFresh", () => {
	const written = checkoutReport({
		action: Option.some("fast-forwarded"),
		state: "present",
		git: Option.some(gitState({ behind: 1 })),
		bundles: [{ name: "kit", state: "not-mounted" }],
	});
	const fresh = checkoutReport({
		git: Option.some(gitState()),
		bundles: [{ name: "kit", state: "present" }],
	});

	it("takes bundles, state and git from the fresh inspection and keeps the outcome", () => {
		const [merged] = mergeFresh([written], [fresh]);
		assert.deepStrictEqual(merged?.bundles, [{ name: "kit", state: "present" }]);
		assert.deepStrictEqual(merged?.git, fresh.git);
		assert.deepStrictEqual(merged?.action, Option.some("fast-forwarded"));
	});

	it("carries over that the write fetched: the re-read fetches nothing, so it cannot say", () => {
		const fetched = { ...written, git: Option.some(gitState({ behind: 1, fetchedNow: true })) };
		const [merged] = mergeFresh([fetched], [fresh]);
		assert.strictEqual(Option.getOrThrow(merged?.git ?? Option.none()).fetchedNow, true);
		const [skipped] = mergeFresh([written], [fresh]);
		assert.isUndefined(Option.getOrThrow(skipped?.git ?? Option.none()).fetchedNow);
	});

	it("keeps an unavailable row's state and an errored row's state, taking only its bundles", () => {
		const unavailable = { ...written, state: "unavailable" as const, git: Option.none() };
		const errored = { ...written, error: Option.some("git failed"), git: Option.none() };
		for (const report of [unavailable, errored]) {
			const [merged] = mergeFresh([report], [fresh]);
			assert.strictEqual(merged?.state, report.state);
			assert.deepStrictEqual(merged?.git, Option.none());
			assert.deepStrictEqual(merged?.bundles, [{ name: "kit", state: "present" }]);
		}
	});

	it("keeps a row the fresh inspection did not return, and the order of the written rows", () => {
		const other = { ...written, name: "other" };
		const merged = mergeFresh([other, written], [fresh]);
		assert.deepStrictEqual(
			merged.map((report) => report.name),
			["other", "shared"],
		);
		assert.deepStrictEqual(merged[0], other);
	});
});

describe("bundlesAddCommand", () => {
	it("takes <repo> and exactly the flags the brief lists: no --no-local, no --fetch, no --bundle", () => {
		const config = configOf(bundlesAddCommand);
		assert.deepStrictEqual(
			config.arguments.map((argument) => nameOf(argument)),
			["repo"],
		);
		assert.deepStrictEqual(
			config.flags.map((flag) => nameOf(flag)),
			[
				"root",
				"config",
				"no-local",
				"name",
				"path",
				"kind",
				"url",
				"branch",
				"bundles",
				"access",
				"purpose",
				"local",
				"no-mount",
			],
		);
	});

	it("its help says it writes, keeps the rest of the file, and that a refusal writes nothing", () => {
		const text = bundlesAddCommand.description ?? "";
		assert.include(text, "[checkouts.<name>]");
		assert.include(text, "every other byte");
		assert.include(text, "Nothing is written when");
		assert.include(text, "--local");
		assert.include(text, "--no-mount");
	});

	it("the bundles help names add among its subcommands", () => {
		assert.include(bundlesCommand.description ?? "", "the subcommands add, mount and update follow it");
	});
});

describe("BundlesAddEnvelope", () => {
	it("holds added, a null mount and exit_code 0 for --no-mount", () => {
		const decoded = Schema.decodeUnknownSync(BundlesAddEnvelope)({
			schema: 1,
			command: "bundles add",
			added: { name: "shared", config_path: "/p/okfit.toml", local: false },
			mount: null,
			exit_code: 0,
		});
		assert.isNull(decoded.mount);
		assert.throws(() =>
			Schema.decodeUnknownSync(BundlesAddEnvelope)({
				schema: 1,
				command: "bundles",
				added: {},
				mount: null,
				exit_code: 0,
			}),
		);
	});
});

describe("hintFor: a bundle name two holders share", () => {
	const holder = (checkout?: string) => ({ ...(checkout === undefined ? {} : { checkout }), path: "/p/x" });
	const clash = (holders: ReadonlyArray<{ checkout?: string; path: string }>) =>
		new BundleSetConfigError({
			reason: 'bundle name "plan" is declared more than once',
			declarations: holders.map(() => "[declared somewhere] no checkout prefix to parse"),
			holders,
		});

	it("names the two checkouts, not their paths", () => {
		assert.strictEqual(
			hintFor(clash([holder("alpha"), holder("beta")])),
			'hint: checkouts alpha and beta each hold a bundle named "plan"; set bundles = [...] on one of them to take only the bundles you want',
		);
	});

	it("says this project's own bundle against one checkout, and names that checkout as the one to narrow", () => {
		assert.strictEqual(
			hintFor(clash([holder(), holder("beta")])),
			`hint: this project's own bundle and checkout beta each hold a bundle named "plan"; set bundles = [...] on checkout beta to take only the bundles you want`,
		);
	});

	it("lists three checkouts with commas, draws a hostile name on one line, and says nothing for another error", () => {
		assert.strictEqual(
			hintFor(clash([holder("aa"), holder("bb"), holder("c\nc")])),
			'hint: checkouts aa, bb and c c each hold a bundle named "plan"; set bundles = [...] on one of them to take only the bundles you want',
		);
		assert.isUndefined(
			hintFor(
				new BundleSetConfigError({
					reason: "checkout inside checkout",
					declarations: ["[checkouts.a]", "[checkouts.b]"],
				}),
			),
		);
		assert.isUndefined(hintFor(new Error("x")));
		// no checkout among the holders, or no holders field at all: nothing to name
		assert.isUndefined(hintFor(clash([holder(), holder()])));
		assert.isUndefined(
			hintFor(
				new BundleSetConfigError({
					reason: 'bundle name "plan" is declared more than once',
					declarations: ["[checkouts.aa] bundle", "[checkouts.bb] bundle"],
				}),
			),
			"declarations are never parsed",
		);
	});
});
