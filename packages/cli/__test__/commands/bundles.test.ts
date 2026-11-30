import { assert, describe, it } from "@effect/vitest";
import { Option } from "effect";
import { bundlesCommand, bundlesMountCommand, bundlesUpdateCommand, mergeFresh } from "../../src/commands/bundles.js";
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
			["mount", "update"],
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
