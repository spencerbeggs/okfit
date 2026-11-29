import { Runtime, Schema } from "effect";

/**
 * `okfit init` was given flags that cannot be combined: `--knowledge-repo` or `--bundle-dir` with a flag that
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
