import type { CheckoutGit, CheckoutReport } from "@okfit/engine";
import { Option } from "effect";

/** What git reports about a clean, fetched checkout that follows `origin/main` and is level with it. */
export const gitState = (overrides: Partial<CheckoutGit> = {}): CheckoutGit => ({
	_tag: "Repository",
	head: "abc1234",
	branch: Option.some("main"),
	following: "main",
	ahead: 0,
	behind: 0,
	fetched: true,
	dirty: false,
	pin: Option.none(),
	urlMismatch: Option.none(),
	localConfig: [],
	operation: Option.none(),
	...overrides,
});

/** A declared submodule checkout, present and level with its remote; `overrides` change what a test is about. */
export const checkoutReport = (overrides: Partial<CheckoutReport> = {}): CheckoutReport => ({
	name: "shared",
	repo: "savvy-web/okf-sandbox",
	path: "bundles/shared",
	kind: "submodule",
	managed: true,
	access: "read-write",
	declaredIn: "project",
	state: "present",
	git: Option.some(gitState()),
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
