import { assert, describe, it } from "@effect/vitest";
import type { CheckoutReport } from "@okfit/engine";
import { bundlesEnvelope } from "@okfit/engine";
import { Option } from "effect";
import { failedRow, invalidRow, report } from "../utils/checkoutReport.js";

const envelope = (
	command: "bundles" | "bundles mount" | "bundles update",
	checkouts: ReadonlyArray<CheckoutReport>,
	extra: { readonly named?: boolean; readonly setError?: string } = {},
) => bundlesEnvelope({ okfitVersion: "0.0.0", command, projectRoot: "/p", checkouts, ...extra });

describe("bundlesEnvelope: the exit code is decided here, once", () => {
	describe("mount and update: an invalid checkout in scope is a config error (64)", () => {
		for (const command of ["bundles mount", "bundles update"] as const) {
			it(`${command}: unnamed, with a valid row beside it: 64, and every row is still there`, () => {
				const out = envelope(command, [report({ name: "ok", action: Option.some("cloned") }), invalidRow("bad")]);
				assert.strictEqual(out.exit_code, 64);
				assert.deepStrictEqual(
					out.checkouts.map((row) => [row.name, row.state]),
					[
						["ok", "missing"],
						["bad", "invalid"],
					],
				);
				assert.strictEqual(
					out.config_error,
					"1 checkout(s) cannot be mounted as declared: bad; fix the config (see the invalid rows above)",
				);
			});

			it(`${command}: named, the same 64 and no longer 1`, () => {
				const out = envelope(command, [invalidRow("bad")], { named: true });
				assert.strictEqual(out.exit_code, 64);
				assert.include(out.config_error ?? "", "bad");
			});

			it(`${command}: skips and unavailable rows never raise the code`, () => {
				const out = envelope(command, [
					report({ name: "a", action: Option.some("skipped"), reason: Option.some("dirty") }),
					report({ name: "b", state: "unavailable", action: Option.some("unavailable") }),
				]);
				assert.strictEqual(out.exit_code, 0);
				assert.isFalse("config_error" in out);
			});

			it(`${command}: 64 wins over a git failure, and both rows are kept`, () => {
				const out = envelope(command, [failedRow("git-bad"), invalidRow("cfg-bad"), invalidRow("cfg-bad2")]);
				assert.strictEqual(out.exit_code, 64);
				assert.deepStrictEqual(
					out.checkouts.map((row) => row.name),
					["git-bad", "cfg-bad", "cfg-bad2"],
				);
				assert.include(out.config_error ?? "", "2 checkout(s) cannot be mounted as declared: cfg-bad, cfg-bad2;");
			});

			it(`${command}: a git failure alone is still 1`, () => {
				assert.strictEqual(envelope(command, [failedRow("x")]).exit_code, 1);
			});

			it(`${command}: a set that cannot be resolved after the write stays 64, with its own message`, () => {
				const out = envelope(command, [report()], { setError: "duplicate bundle" });
				assert.strictEqual(out.exit_code, 64);
				assert.strictEqual(out.set_error, "duplicate bundle");
				assert.isFalse("config_error" in out);
			});
		}
	});

	describe("the list is unchanged", () => {
		it("an invalid row in an unnamed list is 0, and has no config_error", () => {
			const out = envelope("bundles", [invalidRow("bad"), report()]);
			assert.strictEqual(out.exit_code, 0);
			assert.isFalse("config_error" in out);
		});
		it("a named invalid row in the list is 64 (was 1), with the list's wording", () => {
			const out = envelope("bundles", [invalidRow("bad")], { named: true });
			assert.strictEqual(out.exit_code, 64);
			assert.strictEqual(
				out.config_error,
				"1 checkout(s) cannot be used as declared: bad; fix the config (see the invalid rows above)",
			);
		});
		it("64 wins over a git failure row in a named list, and both rows are kept", () => {
			const out = envelope("bundles", [failedRow("git-bad"), invalidRow("cfg-bad")], { named: true });
			assert.strictEqual(out.exit_code, 64);
			assert.deepStrictEqual(
				out.checkouts.map((row) => row.name),
				["git-bad", "cfg-bad"],
			);
		});
		it("a named list whose rows are all valid is 0, whatever the unnamed ones are", () => {
			assert.strictEqual(envelope("bundles", [report()], { named: true }).exit_code, 0);
		});
		it("a git failure is 1", () => {
			assert.strictEqual(envelope("bundles", [failedRow("x")]).exit_code, 1);
		});
	});
});
