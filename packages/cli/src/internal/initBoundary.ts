import type { OkfitConfig } from "@okfit/core";
import { OkfitConfig as OkfitConfigNS } from "@okfit/core";
import { BundleReadOnlyError, escapeText, placePaths, resolveProjectConfig } from "@okfit/engine";
import { Effect, Option, Path, Runtime, Schema } from "effect";

/**
 * `okfit init` was asked to create or stat a path the checkout boundary rule refuses: one that goes through a link
 * stored in a declared checkout that leaves it (or a path inside a checkout that cannot be read), or a config or
 * `.gitignore` path a `read` checkout contains. Nothing was written. A refused request, so exit 64.
 *
 * @internal
 */
export class InitBoundaryError extends Schema.TaggedError<InitBoundaryError>()("InitBoundaryError", {
	/** The bundle's name when the refused path is the bundle's directory or under it, else the path itself. */
	subject: Schema.String,
	what: Schema.Literals(["directory", "path"]),
	checkout: Schema.String,
	link: Schema.String,
	reason: Schema.Literals(["link", "unreadable", "read-only"]),
}) {
	override readonly [Runtime.errorExitCode] = 64;
	override get message(): string {
		const text =
			this.reason === "read-only"
				? `${this.subject} lies inside checkout "${this.checkout}", whose access is read`
				: escapeText({
						subject: this.subject,
						what: this.what,
						checkout: this.checkout,
						link: this.link,
						reason: this.reason,
					});
		return `${text}; okfit init wrote nothing`;
	}
}

/**
 * Places every path `okfit init` would stat or write by the one boundary rule, before it touches any of them, against
 * the checkouts the consumer's config declares (the local file beside it included). `bundleRoot` and `written` are
 * created; `statted` are only checked for existence. A path that leaves a checkout is refused with the set's own
 * finding text; the bundle's directory (or a path under it) inside a `read` checkout is refused with the read-only
 * refusal every writer gives; any other written path inside a `read` checkout is refused too. A path no checkout
 * contains is untouched by this step, so a project with no checkouts initialises exactly as before.
 *
 * @internal
 */
export const placeInitTargets = (input: {
	readonly projectRoot: string;
	readonly fileConfig: OkfitConfig;
	readonly bundleName: string;
	readonly bundleRoot: string;
	readonly written: ReadonlyArray<string>;
	readonly statted: ReadonlyArray<string>;
	readonly resolve: Parameters<typeof resolveProjectConfig>[0];
}) =>
	Effect.gen(function* () {
		const path = yield* Path.Path;
		// The checkouts the config declares, the local overlay included. A local file that cannot be read leaves only the
		// project file's checkouts: it is the consumer's own file, which no checkout can control.
		const resolved = yield* Effect.result(resolveProjectConfig(input.resolve));
		const declared: OkfitConfig =
			resolved._tag === "Success"
				? Option.match(resolved.success.localConfig, {
						onNone: () => resolved.success.fileConfig,
						onSome: (local) => OkfitConfigNS.merge(resolved.success.fileConfig, local),
					})
				: input.fileConfig;
		if (declared.checkouts === undefined) return;
		const targets = [input.bundleRoot, ...input.written, ...input.statted];
		const placed = yield* placePaths({ projectRoot: input.projectRoot, declared, paths: targets });
		const inBundle = (target: string) => {
			const relative = path.relative(input.bundleRoot, target);
			return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
		};
		for (const placement of placed) {
			if (Option.isSome(placement.leaves)) {
				const bundle = inBundle(placement.path);
				return yield* new InitBoundaryError({
					subject: bundle ? input.bundleName : placement.path,
					what: bundle ? "directory" : "path",
					...placement.leaves.value,
				});
			}
		}
		const writes = new Set([input.bundleRoot, ...input.written]);
		for (const placement of placed) {
			const [first] = placement.readOnlyBy;
			if (first === undefined || !writes.has(placement.path)) continue;
			if (inBundle(placement.path)) {
				return yield* new BundleReadOnlyError({
					bundle: input.bundleName,
					root: input.bundleRoot,
					checkout: first,
					...(placement.readOnlyBy.length > 1 ? { checkouts: placement.readOnlyBy } : {}),
				});
			}
			return yield* new InitBoundaryError({
				subject: placement.path,
				what: "path",
				checkout: first,
				link: placement.path,
				reason: "read-only",
			});
		}
	});
