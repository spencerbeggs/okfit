import { Diagnostic } from "@okfit/core";
import type { RepositoryConfigRefusedError } from "@okfit/profiles";
import { plainLine } from "../render/plainLine.js";

/**
 * The one finding a bundle in a declared checkout gets when its checkout's git config is refused.
 *
 * @remarks
 * Always an `error`, whatever `bundle-config-invalid` is set to: a checkout okfit refused to read was not validated, and
 * a run must never pass over it. The refused key names come from the checkout's own git config, so the message is one
 * plain line like every text from another repository. It carries no file (`""`), the bundle's root.
 *
 * @public
 */
export const refusedCheckoutFinding = (input: {
	readonly bundle: string;
	readonly refused: RepositoryConfigRefusedError;
}): Diagnostic =>
	Diagnostic.make({
		file: "",
		code: "bundle-config-invalid",
		severity: "error",
		message: plainLine(`bundle "${input.bundle}" was not validated: ${input.refused.message}`),
	});
