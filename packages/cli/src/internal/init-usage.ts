import { Runtime, Schema } from "effect";

/**
 * `okfit init` was given flags that cannot be combined: `--knowledge-repo` or `--add-bundle` with a flag that
 * describes where a bundle and its config go. A usage error (exit 64); the message names both flags.
 *
 * @public
 */
export class InitUsageError extends Schema.TaggedError<InitUsageError>()("InitUsageError", {
	flag: Schema.String,
	other: Schema.String,
}) {
	override readonly [Runtime.errorExitCode] = 64;
	override get message(): string {
		return `${this.flag} cannot be combined with ${this.other}`;
	}
}

/**
 * `okfit init --add-bundle <name>` was run where it cannot add a bundle: the root config is missing, describes a
 * bundle of its own, discovers no `<name>/okfit.toml`, or `<name>` exists and is not a directory. A usage error
 * (exit 64); nothing was written.
 *
 * @public
 */
export class InitAddBundleError extends Schema.TaggedError<InitAddBundleError>()("InitAddBundleError", {
	name: Schema.String,
	reason: Schema.String,
}) {
	override readonly [Runtime.errorExitCode] = 64;
	override get message(): string {
		return `cannot add bundle "${this.name}": ${this.reason}`;
	}
}
