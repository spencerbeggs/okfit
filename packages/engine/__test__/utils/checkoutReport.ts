import type { CheckoutReport } from "@okfit/engine";
import { Option } from "effect";

/** A declared checkout that is missing, with nothing said about it; `overrides` change what a test is about. */
export const report = (overrides: Partial<CheckoutReport> = {}): CheckoutReport => ({
	name: "shared",
	repo: "github.com/acme/shared",
	path: "bundles/shared",
	kind: "clone",
	managed: true,
	access: "read-write",
	declaredIn: "project",
	state: "missing",
	git: Option.none(),
	bundles: [],
	action: Option.none(),
	reason: Option.none(),
	detail: Option.none(),
	error: Option.none(),
	purpose: Option.none(),
	urlSet: false,
	resolvedPath: Option.none(),
	leftoverModule: Option.none(),
	...overrides,
});

/** A row slice 1 refused: its path leaves the project through a link stored in another checkout. */
export const invalidRow = (name: string): CheckoutReport =>
	report({ name, state: "invalid", reason: Option.some("invalid") });

/** A row whose git operation failed. */
export const failedRow = (name: string): CheckoutReport => report({ name, error: Option.some("fatal: boom") });
