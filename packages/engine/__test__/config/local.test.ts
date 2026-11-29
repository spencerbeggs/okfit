import { assert, describe, it } from "@effect/vitest";
import { localConfigPath } from "../../src/config/local.js";

describe("localConfigPath", () => {
	it("maps each project spelling to its local name", () => {
		assert.strictEqual(localConfigPath("/p/.okfit.toml"), "/p/.okfit.local.toml");
		assert.strictEqual(localConfigPath("/p/okfit.toml"), "/p/okfit.local.toml");
		assert.strictEqual(localConfigPath("/p/.config/okfit.toml"), "/p/.config/okfit.local.toml");
		assert.strictEqual(localConfigPath("/p/custom.toml"), "/p/custom.local.toml");
		assert.strictEqual(localConfigPath("/p/noext"), "/p/noext.local.toml");
	});
});
