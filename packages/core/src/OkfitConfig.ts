import type { ConfigReadError } from "@effected/config-file";
import { ConfigFile, ConfigMerge } from "@effected/config-file";
import { TomlCodec } from "@effected/config-file/toml";
import { GlobPattern } from "@effected/glob";
import { HostedSchema } from "@effected/schemastore";
import type { FileSystem } from "effect";
import { Duration, Effect, Option, Result, Schema, SchemaGetter, SchemaIssue, SchemaTransformation } from "effect";
import { Actor, ActorPattern } from "./Actor.js";
import type { DiagnosticSeverity, LintCode } from "./Diagnostic.js";
import { GENERATED_AT_TOLERANCE_TEXT } from "./GeneratedAtFuture.js";
import { INTEGRITY_KEY, OKFIT_KEY_PREFIX } from "./Integrity.js";
import { Reference } from "./Reference.js";
import { RepoIdentity } from "./RepoIdentity.js";

/**
 * Severity a lint rule is configured to. `"info"` extends spec 4.2's
 * `off | warn | error` so the D-34 `info` defaults are expressible.
 *
 * @public
 */
export const LintLevel = Schema.Literals(["off", "info", "warn", "error"]).annotate({
	title: "Lint severity",
	description: "off — never reported; info, warn, error — the diagnostic's rendered severity.",
	"x-taplo": {
		docs: {
			enumValues: ["Never reported.", "Reported as information.", "Reported as a warning.", "Reported as an error."],
		},
	},
});

/**
 * The type of `LintLevel`.
 * @public
 */
export type LintLevel = typeof LintLevel.Type;

const SHORT_DURATION_RE = /^(\d+)(h|d|w)$/;
const LONG_DURATION_RE = /^\d+(?:\.\d+)?\s+(?:nanos?|micros?|millis?|seconds?|minutes?|hours?|days?|weeks?)$/;
// The union of the two regexes above, as a single check on the encoded
// string (I4): unlike a raw `pattern` annotation key, `Schema.isPattern`'s
// check is what `Schema.toJsonSchemaDocument` actually lowers into the
// document's `pattern` keyword (the same mechanism `Actor.ts` uses), so an
// editor rejects a value (e.g. "soon") that okfit itself would otherwise
// fail the whole config load on. The `u` flag is load-bearing: `isPattern`
// exports a `pattern` only for a Unicode-mode RegExp (EF/Schema.ts isPattern).
const STALE_AFTER_PATTERN_RE =
	/^(?:\d+[hdw]|\d+(?:\.\d+)?\s+(?:nanos?|micros?|millis?|seconds?|minutes?|hours?|days?|weeks?))$/u;
const HOUR_MILLIS = 3_600_000;
const DAY_MILLIS = 86_400_000;
const WEEK_MILLIS = 604_800_000;

const parseStaleAfter = (input: string): Option.Option<Duration.Duration> => {
	const short = SHORT_DURATION_RE.exec(input);
	if (short !== null) {
		const amount = Number(short[1]);
		switch (short[2]) {
			case "h":
				return Option.some(Duration.hours(amount));
			case "d":
				return Option.some(Duration.days(amount));
			default:
				return Option.some(Duration.weeks(amount));
		}
	}
	if (LONG_DURATION_RE.test(input)) {
		return Duration.fromInput(input as Duration.Input);
	}
	return Option.none();
};

const formatStaleAfter = (duration: Duration.Duration): string => {
	const millis = Duration.toMillis(duration);
	if (Number.isInteger(millis) && millis >= 0) {
		if (millis !== 0 && millis % WEEK_MILLIS === 0) return `${millis / WEEK_MILLIS}w`;
		if (millis % DAY_MILLIS === 0) return `${millis / DAY_MILLIS}d`;
		if (millis % HOUR_MILLIS === 0) return `${millis / HOUR_MILLIS}h`;
	}
	return `${millis} millis`;
};

/**
 * `lifecycle.default_stale_after` codec: `^(\d+)(h|d|w)$` or Effect's
 * `"<n> <unit>"` form decodes to a `Duration` (D-30). Encoding emits the
 * shortest exact `w`/`d`/`h` spelling, otherwise `"<n> millis"`.
 *
 * @remarks
 * `@effected/toml` has no duration syntax and `Schema.DurationFromString`
 * rejects `"90d"`, so this is core's own codec (effected-yaml-toml-config-file-app.md §2).
 *
 * @public
 */
export const StaleAfterDuration: Schema.Codec<Duration.Duration, string> = Schema.annotateEncoded<
	Schema.Codec<Duration.Duration, string>
>({
	title: "Stale-after duration",
	description:
		'How long a concept may go unedited before lint `stale` fires. Accepts "<n>h", "<n>d", "<n>w", or Effect\'s "<n> <unit>" long form.',
	default: "90d",
	examples: ["90d", "2w", "12h"],
})(
	Schema.String.pipe(
		Schema.check(
			Schema.isPattern(STALE_AFTER_PATTERN_RE, {
				message: 'expected "<n>h", "<n>d", "<n>w" or "<n> <unit>"',
			}),
		),
		Schema.decodeTo(Schema.Duration, {
			decode: SchemaGetter.transformEffect<Duration.Duration, string>((input, options) =>
				Option.match(parseStaleAfter(input), {
					onNone: () =>
						Effect.fail(
							new SchemaIssue.InvalidValue(
								{ message: `expected "<n>h", "<n>d", "<n>w" or "<n> <unit>", got ${JSON.stringify(input)}` },
								input,
								options,
							),
						),
					onSome: Effect.succeed,
				}),
			),
			encode: SchemaGetter.transform(formatStaleAfter),
		}),
	),
);

/**
 * A `types.<Name>.fields.<key>` declaration (spec 4.2): a description plus
 * either an enum of values with descriptions or `kind = "path"`.
 * @public
 */
export const FieldDeclaration = Schema.Struct({
	description: Schema.String.annotate({ description: "What this extension field means." }),
	values: Schema.optionalKey(
		Schema.Record(Schema.String, Schema.String).annotate({
			description: "The allowed values, each with a one-sentence description.",
		}),
	),
	kind: Schema.optionalKey(
		Schema.Literal("path").annotate({
			description: '"path": the value is a concept id or file path, not one of an enumerated set.',
			examples: ["path"],
		}),
	),
}).annotate({
	title: "Extension field",
	description: "One `[types.<Name>.fields.<key>]` declaration.",
});

/**
 * A `types.<Name>` declaration (spec 4.2).
 * @public
 */
export const TypeDeclaration = Schema.Struct({
	description: Schema.optionalKey(
		Schema.String.annotate({ description: "One-sentence summary of what this type represents." }),
	),
	guidance: Schema.optionalKey(
		Schema.String.annotate({
			description: "Longer guidance shown to an authoring agent or human writing a concept of this type.",
		}),
	),
	required: Schema.optionalKey(
		Schema.Array(Schema.String).annotate({
			description: "Frontmatter keys a concept of this type must carry, beyond `concepts.required`.",
		}),
	),
	require_verified: Schema.optionalKey(
		Schema.Boolean.annotate({
			description:
				"Whether a concept of this type must carry a `verified` entry to satisfy lint `require-verified-unmet`; a concept with status draft is exempt.",
			default: false,
		}),
	),
	fields: Schema.optionalKey(
		Schema.Record(Schema.String, FieldDeclaration).annotate({
			description: "Extension fields this type's frontmatter may declare.",
		}),
	),
}).annotate({
	title: "Concept type",
	description: "One `[types.<Name>]` declaration.",
});

/**
 * A `tags.<name>` declaration (spec 4.2).
 * @public
 */
export const TagDeclaration = Schema.Struct({
	description: Schema.optionalKey(
		Schema.String.annotate({ description: "One-sentence summary of what applying this tag means." }),
	),
}).annotate({ title: "Tag", description: "One `[tags.<name>]` declaration." });

/**
 * The `[lint]` table: one optional `LintLevel` per lint code, snake_case (D-34).
 * @public
 */
export const LintTable = Schema.Struct({
	broken_links: Schema.optionalKey(
		LintLevel.annotate({
			title: "broken-links",
			description:
				'A link in a concept\'s body or a path field in its frontmatter does not resolve, or names a #heading its target concept does not have. Default "warn".',
			default: "warn",
		}),
	),
	missing_index: Schema.optionalKey(
		LintLevel.annotate({
			title: "missing-index",
			description:
				'A concept-holding directory has no index.md file in the bundle (an index.md that exists but fails to load is reported by its own error instead). Default "warn".',
			default: "warn",
		}),
	),
	unknown_type: Schema.optionalKey(
		LintLevel.annotate({
			title: "unknown-type",
			description:
				"A concept's type is not one of the config's declared [types.<Name>]. Default \"error\", off when no types are declared.",
			default: "error",
		}),
	),
	required_key_missing: Schema.optionalKey(
		LintLevel.annotate({
			title: "required-key-missing",
			description: 'A concept is missing a frontmatter key its type or concepts.required requires. Default "error".',
			default: "error",
		}),
	),
	field_value_unknown: Schema.optionalKey(
		LintLevel.annotate({
			title: "field-value-unknown",
			description: 'A frontmatter field\'s value is not one of its declared values. Default "error".',
			default: "error",
		}),
	),
	require_verified_unmet: Schema.optionalKey(
		LintLevel.annotate({
			title: "require-verified-unmet",
			description:
				'A concept whose type sets require_verified = true carries no verified entry and is not a draft. Default "error".',
			default: "error",
		}),
	),
	verified_before_change: Schema.optionalKey(
		LintLevel.annotate({
			title: "verified-before-change",
			description:
				'A concept has verification events, but the ones at or after generated.at give a lower trust tier than all of them would: the content changed after it was verified (OKF 0.3 §5.3, "verified before the last change"). Draft, deprecated and unknown-status concepts are exempt. Default "warn".',
			default: "warn",
		}),
	),
	family_invalid: Schema.optionalKey(
		LintLevel.annotate({
			title: "family-invalid",
			description: `okfit's own ${INTEGRITY_KEY} family does not match its shape. Default "error".`,
			default: "error",
		}),
	),
	computation_runtime_missing: Schema.optionalKey(
		LintLevel.annotate({
			title: "computation-runtime-missing",
			description: 'A referenced computation\'s runtime is not available. Default "error".',
			default: "error",
		}),
	),
	footnote_source_unknown: Schema.optionalKey(
		LintLevel.annotate({
			title: "footnote-source-unknown",
			description: 'A footnote\'s source does not resolve. Default "warn".',
			default: "warn",
		}),
	),
	footnote_undefined: Schema.optionalKey(
		LintLevel.annotate({
			title: "footnote-undefined",
			description: 'A footnote reference has no matching definition line in the body. Default "warn".',
			default: "warn",
		}),
	),
	log_frontmatter: Schema.optionalKey(
		LintLevel.annotate({
			title: "log-frontmatter",
			description: 'log.md carries frontmatter, which the spec reserves against. Default "warn".',
			default: "warn",
		}),
	),
	actor_prefix_unknown: Schema.optionalKey(
		LintLevel.annotate({
			title: "actor-prefix-unknown",
			description:
				'An actor in generated.by, verified[].by or sources[].author uses a scheme other than human, team, process or a producer shape; it is accepted and read as non-human. Default "info".',
			default: "info",
		}),
	),
	actor_email: Schema.optionalKey(
		LintLevel.annotate({
			title: "actor-email",
			description: `An actor in generated.by, verified[].by, ${INTEGRITY_KEY}.verified.by or [actors].humans contains "@", so an email address or domain is stored in the bundle or its config. Use a human:<id> without the domain. Default "warn".`,
			default: "warn",
		}),
	),
	verified_actor_unknown: Schema.optionalKey(
		LintLevel.annotate({
			title: "verified-actor-unknown",
			description: `A human verified[].by or ${INTEGRITY_KEY}.verified.by matches no entry of a non-empty [actors].humans. Silent when the list is empty. Default "warn".`,
			default: "warn",
		}),
	),
	legacy_timestamp: Schema.optionalKey(
		LintLevel.annotate({
			title: "legacy-timestamp",
			description: 'A concept uses the legacy timestamp field instead of generated.at. Default "info".',
			default: "info",
		}),
	),
	config_unknown_key: Schema.optionalKey(
		LintLevel.annotate({
			title: "config-unknown-key",
			description: 'The config file declares a top-level key the schema does not recognize. Default "warn".',
			default: "warn",
		}),
	),
	config_okf_version_stale: Schema.optionalKey(
		LintLevel.annotate({
			title: "config-okf-version-stale",
			description:
				'The config sets okf_version and the bundle-root index.md declares a different one; the index decides how the bundle reads, so the config value is stale. Default "warn".',
			default: "warn",
		}),
	),
	stale: Schema.optionalKey(
		LintLevel.annotate({
			title: "stale",
			description: 'A concept is past its stale_after instant. Default "info".',
			default: "info",
		}),
	),
	walk_unreadable: Schema.optionalKey(
		LintLevel.annotate({
			title: "walk-unreadable",
			description: 'A directory in the bundle could not be read while walking. Default "warn".',
			default: "warn",
		}),
	),
	read_changed: Schema.optionalKey(
		LintLevel.annotate({
			title: "read-changed",
			description:
				'A file in the bundle was replaced while it was being read, so it was left out of this load; reading again may succeed. Output derived from the changed file is held back: its own stamp, and the indexes and log that would list it. Default "warn".',
			default: "warn",
		}),
	),
	frontmatter_missing: Schema.optionalKey(
		LintLevel.annotate({
			title: "frontmatter-missing",
			description:
				'A .md file other than index.md or log.md has no frontmatter, so it is not a concept and is skipped (OKF 0.3 §3.2). Default "warn".',
			default: "warn",
		}),
	),
	type_missing: Schema.optionalKey(
		LintLevel.annotate({
			title: "type-missing",
			description:
				'A .md file\'s frontmatter has no non-empty string type, so it is not a concept and is skipped (OKF 0.3 §3.2). Default "warn".',
			default: "warn",
		}),
	),
	symlink_escape: Schema.optionalKey(
		LintLevel.annotate({
			title: "symlink-escape",
			description:
				'A file or directory in the bundle is a symbolic link whose target lies outside the bundle root or cannot be resolved (a missing target, a link loop, an unreadable target); it is not read, nothing under it is walked, and it is not part of the bundle. Pruned directory names such as node_modules are not checked, and hidden ones only when hidden files are included (OKF 0.3 §3.2). Default "warn".',
			default: "warn",
		}),
	),
	generated_at_drift: Schema.optionalKey(
		LintLevel.annotate({
			title: "generated-at-drift",
			description:
				'A committed concept\'s generated.at is missing or does not match its last body-changing commit, and is not otherwise authoritative (issue #19: a stamp recorded during the unchanged-body run survives a squash/rebase merge). Default "warn".',
			default: "warn",
		}),
	),
	verified_drift: Schema.optionalKey(
		LintLevel.annotate({
			title: "verified-drift",
			description: `A concept's latest human verification no longer covers its current content: the body or authored frontmatter changed since, the binding (${INTEGRITY_KEY}.verified) is missing, a later human entry is unbound, or the bound verifier is not in a non-empty [actors].humans. Draft and deprecated concepts are exempt, since okfit verify refuses them. A signal to re-verify, not a gate. Default "warn".`,
			default: "warn",
		}),
	),
	status_missing: Schema.optionalKey(
		LintLevel.annotate({
			title: "status-missing",
			description:
				'A concept carries neither status nor verified, so it silently reads as stable (issue #110). Off by default because the spec reads an absent status as stable; the software-project profile raises it to "warn".',
			default: "off",
		}),
	),
	source_resource_missing: Schema.optionalKey(
		LintLevel.annotate({
			title: "source-resource-missing",
			description:
				'A resource or sources[].resource path resolves neither in the bundle nor on disk relative to the concept (issue #106). Default "warn".',
			default: "warn",
		}),
	),
	resource_ignored: Schema.optionalKey(
		LintLevel.annotate({
			title: "resource-ignored",
			description:
				'A resource or sources[].resource path names a file that exists locally but is gitignored, so every other checkout sees it missing (issue #279). Skipped outside a git repository and under --skip-provenance. Default "error".',
			default: "error",
		}),
	),
	resource_untracked: Schema.optionalKey(
		LintLevel.annotate({
			title: "resource-untracked",
			description:
				'A resource or sources[].resource path names a file that exists locally but git does not track yet; not raised once the file is staged (issue #279). Skipped outside a git repository and under --skip-provenance. Default "warn".',
			default: "warn",
		}),
	),
	resource_outside_project: Schema.optionalKey(
		LintLevel.annotate({
			title: "resource-outside-project",
			description:
				'A resource value resolves outside the project root, directly or through a symlink, so okfit never reads, stats or asks git about the target (okfit\'s repository check, not OKF). Default "info".',
			default: "info",
		}),
	),
	superseded_by_orphan: Schema.optionalKey(
		LintLevel.annotate({
			title: "superseded-by-orphan",
			description:
				'A concept carries superseded_by but its status is not deprecated; superseded_by has a meaning only with status: deprecated (OKF 0.3 §5.4). Default "warn".',
			default: "warn",
		}),
	),
	superseded_by_unresolved: Schema.optionalKey(
		LintLevel.annotate({
			title: "superseded-by-unresolved",
			description:
				'A deprecated concept\'s superseded_by resolves to an asset, an external value or the concept itself rather than a replacement concept (OKF 0.3 §5.4). A missing target is reported by broken-links. Default "warn".',
			default: "warn",
		}),
	),
	generated_missing: Schema.optionalKey(
		LintLevel.annotate({
			title: "generated-missing",
			description:
				'A concept has no readable generated block (none, one written without a readable generated.by, or only a legacy timestamp) while actors.agent is configured; okfit sync creates one that is unwritten or a plain null, and the others need a hand edit (issue #73). Default "warn"; silent when actors.agent is unset.',
			default: "warn",
		}),
	),
	computation_missing: Schema.optionalKey(
		LintLevel.annotate({
			title: "computation-missing",
			description:
				'An Attested Computation has no computation: no computation key, and nothing in its Computation section that the bundle\'s OKF version reads as one (under 0.3 the first fenced block, §10.3; under 0.2 the text of a top-level section), so it is not attestable. Default "warn".',
			default: "warn",
		}),
	),
	generated_at_future: Schema.optionalKey(
		LintLevel.annotate({
			title: "generated-at-future",
			description: `A concept's generated.at is more than ${GENERATED_AT_TOLERANCE_TEXT} later than now, so no verification can count yet (OKF 0.3 §5.3) and okfit verify refuses it; run okfit sync, which re-stamps it to now (commit any edits to it first). Default "warn".`,
			default: "warn",
		}),
	),
	reference_not_mounted: Schema.optionalKey(
		LintLevel.annotate({
			title: "reference-not-mounted",
			description:
				'A named reference resolves to a declared repository, but no checkout of it is present here, so the target is not checked. Default "info".',
			default: "info",
		}),
	),
	reference_missing: Schema.optionalKey(
		LintLevel.annotate({
			title: "reference-missing",
			description:
				'A named reference resolves to a mounted checkout or the consumer\'s own repository, but the path it names does not exist there. Default "warn".',
			default: "warn",
		}),
	),
	reference_undeclared: Schema.optionalKey(
		LintLevel.annotate({
			title: "reference-undeclared",
			description:
				'A link uses a name:path form whose name no [references.<name>] declares, so it is read as an ordinary external link. Default "warn".',
			default: "warn",
		}),
	),
	reference_local_only: Schema.optionalKey(
		LintLevel.annotate({
			title: "reference-local-only",
			description:
				'A named reference resolves only through a checkout declared in the ignored local config file, so a clean clone cannot check it. Default "info".',
			default: "info",
		}),
	),
	config_misplaced_key: Schema.optionalKey(
		LintLevel.annotate({
			title: "config-misplaced-key",
			description:
				"A config key sits in the wrong file: a consumer-only table such as [checkouts] in a mounted bundle's own okfit.toml, or a bundle-only table in the consumer's. The key is ignored and the message names the right file. Default \"warn\".",
			default: "warn",
		}),
	),
	config_local_tracked: Schema.optionalKey(
		LintLevel.annotate({
			title: "config-local-tracked",
			description:
				'The local config file (okfit.local.toml and its two other spellings) is tracked by git, so it is no longer private to one checkout. Default "warn".',
			default: "warn",
		}),
	),
	bundle_config_invalid: Schema.optionalKey(
		LintLevel.annotate({
			title: "bundle-config-invalid",
			description:
				'A mounted bundle\'s own okfit.toml is missing or fails to decode, so the bundle cannot be validated. Default "error".',
			default: "error",
		}),
	),
	publication_drift: Schema.optionalKey(
		LintLevel.annotate({
			title: "publication-drift",
			description: `A Publication's ${OKFIT_KEY_PREFIX}renders[].body is missing or no longer matches the current body of the concept it names, so the published page may restate stale facts. Default "warn".`,
			default: "warn",
		}),
	),
	publication_orphan: Schema.optionalKey(
		LintLevel.annotate({
			title: "publication-orphan",
			description: `A Publication's ${OKFIT_KEY_PREFIX}surface or ${OKFIT_KEY_PREFIX}renders[].path does not resolve to a concept, or ${OKFIT_KEY_PREFIX}renders is not a list of { path, body } entries. Default "error".`,
			default: "error",
		}),
	),
	surface_unmatched: Schema.optionalKey(
		LintLevel.annotate({
			title: "surface-unmatched",
			description:
				'A Surface\'s resource glob matches no file or directory; legitimate in a brand-new monorepo, so it only warns. Default "warn".',
			default: "warn",
		}),
	),
	index_metadata_invalid: Schema.optionalKey(
		LintLevel.annotate({
			title: "index-metadata-invalid",
			description:
				'The bundle-root index.md frontmatter carries an okf_version that is not a quoted <major>.<minor> string, or a title, description or license that is not a string; the value is read best-effort. Default "warn".',
			default: "warn",
		}),
	),
	entry_ignored: Schema.optionalKey(
		LintLevel.annotate({
			title: "entry-ignored",
			description:
				'An entry or mapping the spec defines (a sources, verified or parameters entry, generated) lacks a REQUIRED key or has one okfit cannot read, so it is ignored (OKF 0.3 §11.2 rule 3). Default "warn".',
			default: "warn",
		}),
	),
	value_malformed: Schema.optionalKey(
		LintLevel.annotate({
			title: "value-malformed",
			description:
				'A defined value okfit cannot read in its defined shape (wrong type, unparsable timestamp, malformed optional key) is read as absent; a malformed stale_after reads as malformed, never fresh (OKF 0.3 §5.5, §11.2). Default "warn".',
			default: "warn",
		}),
	),
	value_unknown: Schema.optionalKey(
		LintLevel.annotate({
			title: "value-unknown",
			description:
				'A defined key carries a value outside its vocabulary (today: status); the value is kept and the concept is not read as current knowledge (OKF 0.3 §5.4, §11.2 rule 4). Default "warn".',
			default: "warn",
		}),
	),
	non_concept_unlisted: Schema.optionalKey(
		LintLevel.annotate({
			title: "non-concept-unlisted",
			description:
				'A .md file is not a concept (no frontmatter, or no type) and matches no glob in [bundle] non_concepts. An okfit opinion, not OKF conformance (§3.2 allows such files). Silent when non_concepts is absent. Default "warn".',
			default: "warn",
		}),
	),
}).annotate({
	title: "Lint severities",
	description: "Per-code severity overrides. Any key omitted keeps its default.",
});

/**
 * Scan a glob once, left to right, for a `[` or `{` that never closes; the
 * result is the rejection message tail naming the opener, or `undefined` when
 * none is left open. A backslash escapes the next character; a class closes at
 * the first `]` after at least one member, where a leading `!` or `^` is not a
 * member (so `[]a]` and `[!]a]` are classes but `[]` and `[!]` are not) and a
 * POSIX `[:name:]` inside it is one unit; a `{` inside a class is literal;
 * braces are counted by depth. A stray `]` or `}` is literal text.
 */
const unclosedGlobMessage = (glob: string): string | undefined => {
	let depth = 0; // open `{` groups outside any class
	let classStart = -1; // index of the open `[`, or -1 when not inside a class
	let firstMember = -1; // index of the class's first member: a `]` before it is a member, not the close
	for (let i = 0; i < glob.length; i++) {
		const ch = glob[i];
		if (ch === "\\") {
			i++;
		} else if (classStart >= 0) {
			if (ch === "[" && glob[i + 1] === ":") {
				// `[:name:]` is one unit: skip past its closing `:]` when it is well formed.
				let j = i + 2;
				while (j < glob.length && /[a-z]/.test(glob[j] ?? "")) j++;
				if (j > i + 2 && glob[j] === ":" && glob[j + 1] === "]") i = j + 1;
			} else if (ch === "]" && i > firstMember) {
				classStart = -1;
			}
		} else if (ch === "[") {
			classStart = i;
			firstMember = glob[i + 1] === "!" || glob[i + 1] === "^" ? i + 2 : i + 1;
		} else if (ch === "{") {
			depth++;
		} else if (ch === "}" && depth > 0) {
			depth--;
		}
	}
	if (classStart >= 0) {
		return `"[" opens a character class that never closes; to match a literal bracket write '\\[' in single quotes or "\\\\[" in double quotes`;
	}
	return depth > 0
		? `"{" opens a brace group that never closes; to match a literal brace write '\\{' in single quotes or "\\\\{" in double quotes`
		: undefined;
};

// Annotations go on the bare string BEFORE the checks: a check built with `makeFilter` has no JSON Schema
// form, and a string whose last check is one drops its own annotations when lowered.
const nameSchema = (annotations: {
	readonly title: string;
	readonly description: string;
	readonly examples: ReadonlyArray<string>;
}) =>
	Schema.String.annotate(annotations)
		.check(Schema.isPattern(Reference.NAME_PATTERN))
		.check(
			Schema.makeFilter(
				(value: string) =>
					Reference.isValidName(value) ||
					`Expected a name that is not a reserved URL scheme, got ${JSON.stringify(value)}`,
			),
		);

const NAME_DESCRIPTION =
	"a lower-case letter, then lower-case letters, digits or hyphens, two to 32 characters in all. A URL scheme such as http, https, git or file is reserved.";

// A bundle, checkout or reference name, as a key (`isPropertyNames`) or an array member.
const ReferenceName = nameSchema({
	title: "Name",
	description: `A bundle, checkout or reference name: ${NAME_DESCRIPTION}`,
	examples: ["company", "kit"],
});

/**
 * What an agent may do with a bundle or checkout.
 *
 * @public
 */
export const Access = Schema.Literals(["read", "read-write"]).annotate({
	title: "Access",
	description:
		'"read" lets an agent read the bundle; "read-write" also lets it write. A checkout may narrow what the repository allows, never widen it.',
	examples: ["read", "read-write"],
});

/**
 * The type of `Access`.
 * @public
 */
export type Access = typeof Access.Type;

const repoField = (title: string, description: string) =>
	Schema.String.annotate({
		title,
		description,
		examples: ["savvy-web/okf-sandbox", "https://github.com/savvy-web/company.git"],
	}).check(
		Schema.makeFilter(
			(value: string) =>
				Option.isSome(RepoIdentity.normalize(value)) ||
				`Expected a repository as "owner/name" or a GitHub URL, got ${JSON.stringify(value)}`,
		),
	);

/** Why `value` is not a directory inside a repository, or `undefined` when it is one. */
const repositoryPathProblem = (value: string): string | undefined => {
	if (value.trim() === "") return "is empty";
	if (value.includes("\0")) return "contains a NUL character";
	if (value.includes("\\")) return "contains a backslash";
	if (value.startsWith("/") || /^[A-Za-z]:/.test(value)) return "is absolute";
	if (value.split("/").some((segment) => segment === ".." || segment === ".")) return 'has a "." or ".." segment';
	return undefined;
};

type LintTableKey = keyof typeof LintTable.fields;

/**
 * The `OkfitConfig` struct schema. Exported only so the `OkfitConfigFields`
 * type below is reachable from the rollup; the barrel never re-exports this
 * value, so it stays out of the named public surface.
 * @public
 */
export const okfitConfigFields = Schema.Struct({
	okf_version: Schema.optionalKey(
		Schema.String.annotate({
			title: "OKF spec version",
			description:
				"The okf_version okfit writes into a bundle-root index.md that declares none (okfit init, okfit sync). The bundle's own declaration decides how it is read. When the root index.md declares a different version, the lint config-okf-version-stale reports this value as stale.",
			examples: ["0.3"],
		}),
	),
	repo: Schema.optionalKey(
		repoField(
			"This repository",
			'The consumer\'s own repository as "owner/name" (GitHub) or a git URL. Falls back to the origin remote of the project root. Lets a reference to this repository resolve to the project root.',
		),
	),
	bundle: Schema.optionalKey(
		Schema.Struct({
			name: Schema.optionalKey(
				nameSchema({
					title: "Bundle name",
					description: `The bundle's name, defaulting to the base name of the bundle directory: ${NAME_DESCRIPTION}`,
					examples: ["patterns"],
				}),
			),
			path: Schema.optionalKey(
				Schema.String.annotate({
					title: "Bundle directory",
					description: "The OKF bundle's root directory, relative to the project root.",
					default: "okf",
					examples: ["okf"],
				}),
			),
			profile: Schema.optionalKey(
				Schema.String.annotate({
					title: "Profile name",
					description:
						'The named profile merged under `DEFAULTS < profile < file`, or "none" to disable profile merging.',
					default: "software-project",
					examples: ["software-project", "none"],
				}),
			),
			non_concepts: Schema.optionalKey(
				Schema.Array(
					Schema.String.check(
						Schema.makeFilter((value: string) => {
							const unclosed = unclosedGlobMessage(value);
							if (unclosed !== undefined) {
								return `Expected a valid glob pattern, got ${JSON.stringify(value)}: ${unclosed}`;
							}
							const compiled = GlobPattern.compileResult(value);
							return Result.isSuccess(compiled) || `Expected a valid glob pattern, got ${JSON.stringify(value)}`;
						}),
					),
				).annotate({
					title: "Non-concept Markdown",
					description:
						"Globs, relative to the bundle root, of .md files that may have no frontmatter or no type (OKF 0.3 §3.2 lets a bundle hold README.md, AGENTS.md, CONTRIBUTING.md and SKILL.md). A `[` or `{` that never closes is rejected; to match the character itself write '\\[' in single quotes or \"\\\\[\" in double quotes. When set, any other typeless .md is the lint non-concept-unlisted, and the okfit plugin's hook stops an agent writing one. Absent: no restriction.",
					examples: [["**/README.md", "**/AGENTS.md"]],
				}),
			),
		}).annotate({
			title: "Bundle location and profile",
			description: "Where the OKF bundle lives and which profile merges under it.",
		}),
	),
	concepts: Schema.optionalKey(
		Schema.Struct({
			required: Schema.optionalKey(
				Schema.Array(Schema.String).annotate({
					title: "Required frontmatter keys",
					description: "Frontmatter keys every concept must carry, beyond the spec's required set.",
					default: [],
				}),
			),
			tags: Schema.optionalKey(
				Schema.Struct({
					required: Schema.optionalKey(
						Schema.Array(Schema.String).annotate({
							title: "Required tags",
							description: "Tags every concept must carry.",
							default: [],
						}),
					),
				}),
			),
		}).annotate({
			title: "Concept-level requirements",
			description: "Requirements every concept in the bundle must satisfy, beyond the spec's own.",
		}),
	),
	lifecycle: Schema.optionalKey(
		Schema.Struct({ default_stale_after: Schema.optionalKey(StaleAfterDuration) }).annotate({
			title: "Concept lifecycle",
			description: "Staleness policy for the bundle.",
		}),
	),
	actors: Schema.optionalKey(
		Schema.Struct({
			agent: Schema.optionalKey(
				Actor.annotate({
					title: "Agent actor",
					description: "The actor id an agent writes as `generated.by`.",
				}),
			),
			humans: Schema.optionalKey(
				Schema.Array(ActorPattern).annotate({
					title: "Human actors",
					description:
						'The humans allowed to verify concepts in this bundle: "human:<id>" ids or id globs ("human:spencer*"). Empty or absent lets any resolved identity verify; non-empty makes it an allow-list for okfit verify and the trust signal. Never an email address.',
					default: [],
					examples: [["human:spencer" as ActorPattern], ["human:spencer", "human:team-*"] as Array<ActorPattern>],
				}),
			),
		}).annotate({
			title: "Actor identities",
			description: "Who authors and verifies concepts in this bundle.",
		}),
	),
	lint: Schema.optionalKey(LintTable),
	types: Schema.optionalKey(
		Schema.Record(Schema.String, TypeDeclaration).annotate({
			title: "Concept type declarations",
			description: "One entry per concept type, keyed by type name.",
		}),
	),
	tags: Schema.optionalKey(
		Schema.Record(Schema.String, TagDeclaration).annotate({
			title: "Tag declarations",
			description: "One entry per tag, keyed by tag name.",
		}),
	),
	bundle_set: Schema.optionalKey(
		Schema.Struct({
			discover: Schema.Array(Schema.String).annotate({
				title: "Discovery globs",
				description:
					"Globs, relative to this config file's directory, that name the okfit.toml of each bundle the repository holds.",
				examples: [["*/okfit.toml"]],
			}),
		}).annotate({
			title: "Bundle set",
			description: "How a knowledge repository finds the bundles it holds.",
		}),
	),
	bundles: Schema.optionalKey(
		Schema.Record(
			Schema.String,
			Schema.Struct({
				path: Schema.String.annotate({
					title: "Bundle path",
					description: "The bundle's root directory, relative to this config file's directory.",
					examples: ["../shared/okf"],
				}),
				access: Schema.optionalKey(Access),
			}).annotate({ title: "Bundle", description: "A bundle declared directly, with no checkout." }),
		)
			.check(Schema.isPropertyNames(ReferenceName))
			.annotate({
				title: "Bundles",
				description: "Bundles declared directly, keyed by bundle name. Each carries its own okfit.toml.",
			}),
	),
	checkouts: Schema.optionalKey(
		Schema.Record(
			Schema.String,
			Schema.Struct({
				repo: repoField("Checkout repository", "The repository this checkout holds."),
				path: Schema.String.annotate({
					title: "Checkout path",
					description: "Where the checkout sits, relative to this config file's directory.",
					examples: [".repos/company"],
				}),
				kind: Schema.optionalKey(
					Schema.Literals(["submodule", "clone", "path"]).annotate({
						title: "Checkout kind",
						description: "How the checkout is present: a git submodule, a separate clone, or a plain path.",
						examples: ["submodule"],
					}),
				),
				bundles: Schema.optionalKey(
					Schema.Array(ReferenceName).annotate({
						title: "Selected bundles",
						description: "Which of the repository's bundles to take. Absent: every bundle its root config discovers.",
						examples: [["patterns", "kit"]],
					}),
				),
				access: Schema.optionalKey(Access),
				purpose: Schema.optionalKey(
					Schema.String.annotate({
						title: "Purpose",
						description: "What this checkout is for, told to an agent at session start.",
					}),
				),
				layout: Schema.optionalKey(
					Schema.String.annotate({
						title: "Layout",
						description: "How the checkout is organised, told to an agent at session start.",
					}),
				),
				start_here: Schema.optionalKey(
					Schema.String.annotate({
						title: "Start here",
						description: "The first path an agent should read in this checkout.",
					}),
				),
			}).annotate({ title: "Checkout", description: "A repository checkout that is present here." }),
		)
			.check(Schema.isPropertyNames(ReferenceName))
			.annotate({
				title: "Checkouts",
				description: "Repository checkouts present here, keyed by name. A checkout states where a repository is.",
			}),
	),
	references: Schema.optionalKey(
		Schema.Record(
			Schema.String,
			Schema.Struct({
				repo: repoField("Reference repository", "The repository the name stands for."),
				path: Schema.optionalKey(
					Schema.String.annotate({
						title: "Reference path",
						description:
							'A relative directory inside that repository the name is rooted at: no leading "/", drive letter, backslash, "." or ".." segment.',
						examples: ["kit"],
					}).check(
						Schema.makeFilter((value: string) => {
							const problem = repositoryPathProblem(value);
							return problem === undefined
								? true
								: `Expected a relative directory inside the repository, but ${JSON.stringify(value)} ${problem}`;
						}),
					),
				),
			}).annotate({ title: "Reference", description: "What a name: prefix means in this bundle." }),
		)
			.check(Schema.isPropertyNames(ReferenceName))
			.annotate({
				title: "Named references",
				description: "Names a link or resource may use as name:path, keyed by name.",
			}),
	),
	contribute: Schema.optionalKey(
		Schema.Struct({
			flow: Schema.optionalKey(
				Schema.Literals(["pull-request", "push"]).annotate({
					title: "Contribution flow",
					description: "How a change reaches this repository.",
					examples: ["pull-request"],
				}),
			),
			branch: Schema.optionalKey(
				Schema.String.annotate({
					title: "Branch pattern",
					description: "The branch a change is made on; {topic} stands for the change's topic.",
					examples: ["okf/{topic}"],
				}),
			),
			merge: Schema.optionalKey(
				Schema.Literals(["auto-squash", "squash", "none"]).annotate({
					title: "Merge policy",
					description: "How an accepted change is merged.",
					examples: ["auto-squash"],
				}),
			),
			signed: Schema.optionalKey(
				Schema.Boolean.annotate({
					title: "Signed commits",
					description: "Whether commits must be signed.",
				}),
			),
			needs_approval: Schema.optionalKey(
				Schema.Array(Schema.String).annotate({
					title: "Approval globs",
					description: "Globs of paths whose change needs human approval.",
					examples: [[".github/**", "**/okfit.toml"]],
				}),
			),
		}).annotate({
			title: "Contribution policy",
			description: "How to contribute to this knowledge repository.",
		}),
	),
	extensions: Schema.Record(Schema.String, Schema.Unknown),
});

/**
 * The version of the config JSON Schema {@link okfitConfigDocumentFields}
 * describes, `major.minor` only (no patch segment). Core owns this number
 * because it owns the shape: an additive optional key is a minor bump, a
 * removed or retyped key is a major bump. {@link okfitConfigSchemaHost}
 * derives its published `versions` from this constant rather than
 * restating it, so the two can never disagree; `pnpm schema:check`'s DRIFT
 * check refuses a published document that no longer matches this struct
 * (okfit #137).
 *
 * @public
 */
export const CONFIG_SCHEMA_VERSION = "1.0" as const;

/**
 * Where the published `config` JSON Schema document lives and which
 * version is current — the one identity `lib/configs/schemastore.config.ts`
 * and `@okfit/engine`'s `init` (the `#:schema` directive, via
 * {@link SCHEMA_DIRECTIVE}) both derive from, so the URL a fresh config
 * points at and the one the generated document declares can never disagree
 * (C-18). `versions` derives from {@link CONFIG_SCHEMA_VERSION} (okfit
 * #137) rather than restating the number, so this host and the CLI's
 * `--version` `config-schema` segment can never drift apart. Core owns
 * this identity because it owns the shape and the version; engine's `init`
 * only consumes it (C-22).
 *
 * @public
 */
export const okfitConfigSchemaHost = HostedSchema.github({
	repo: "spencerbeggs/okfit",
	path: "schemas",
	name: "config",
	versions: [CONFIG_SCHEMA_VERSION],
	appendVersion: false,
});

/**
 * C-22's directive `okfit init` writes ahead of a fresh config file, plus
 * the blank line Tombi requires.
 *
 * @public
 */
export const SCHEMA_DIRECTIVE = `#:schema ${okfitConfigSchemaHost.$id}\n\n`;

/**
 * The schema the published JSON Schema document is generated from (C-15):
 * `okfitConfigFields` minus `extensions` (wire bookkeeping no human writes),
 * with an open rest so unknown top-level keys are permitted at the root while
 * every declared table stays closed (C-16, D-31).
 *
 * @public
 */
export const okfitConfigDocumentFields = Schema.StructWithRest(
	Schema.Struct({
		okf_version: okfitConfigFields.fields.okf_version,
		repo: okfitConfigFields.fields.repo,
		bundle: okfitConfigFields.fields.bundle,
		bundle_set: okfitConfigFields.fields.bundle_set,
		bundles: okfitConfigFields.fields.bundles,
		checkouts: okfitConfigFields.fields.checkouts,
		references: okfitConfigFields.fields.references,
		contribute: okfitConfigFields.fields.contribute,
		concepts: okfitConfigFields.fields.concepts,
		lifecycle: okfitConfigFields.fields.lifecycle,
		actors: okfitConfigFields.fields.actors,
		lint: okfitConfigFields.fields.lint,
		types: okfitConfigFields.fields.types,
		tags: okfitConfigFields.fields.tags,
	}),
	[Schema.Record(Schema.String, Schema.Unknown)],
).annotate({
	title: "okfit config",
	description:
		"okfit's TOML config file (OKF spec 4.2). Unrecognized top-level keys are preserved verbatim and produce a config-unknown-key warning, never a validation error.\nhttps://github.com/spencerbeggs/okfit#configuration",
	"x-tombi-toml-version": "v1.1.0",
});

/**
 * The decoded config: spec 4.2's shape as a plain object (D-28). Every key is
 * optional except `extensions`, which holds unknown top-level keys verbatim (D-31).
 * @public
 */
export type OkfitConfig = typeof okfitConfigFields.Type;

/**
 * The field shape behind `OkfitConfig`, exported type-only so the barrel can
 * re-export the name without adding a runtime value to the public surface.
 * @public
 */
export type OkfitConfigFields = typeof okfitConfigFields.fields;

type OkfitConfigEncoded = (typeof okfitConfigFields)["Encoded"];
interface RawTable {
	readonly [key: string]: unknown;
}

const RawTable = Schema.Record(Schema.String, Schema.Unknown);
const KNOWN_KEYS = new Set(Object.keys(okfitConfigFields.fields).filter((key) => key !== "extensions"));

// Record<string, unknown> <-> struct, partitioning unknown top-level keys into
// `extensions` (package-json internal/wire.ts precedent; contract deviation 4).
const OkfitConfigWire = RawTable.pipe(
	Schema.decodeTo(
		okfitConfigFields,
		SchemaTransformation.transform({
			decode: (raw: RawTable): OkfitConfigEncoded => {
				const known: Record<string, unknown> = {};
				// Null prototype: `extensions["__proto__"] = v` on a plain object would
				// reassign the prototype instead of storing the key.
				const extensions: Record<string, unknown> = Object.create(null);
				for (const [key, value] of Object.entries(raw)) {
					if (KNOWN_KEYS.has(key)) known[key] = value;
					else extensions[key] = value;
				}
				return { ...known, extensions } as unknown as OkfitConfigEncoded;
			},
			encode: (encoded: OkfitConfigEncoded): RawTable => {
				const { extensions, ...known } = encoded;
				// Typed fields win a collision: `extensions` can never shadow a known key.
				return { ...extensions, ...known };
			},
		}),
	),
) as unknown as Schema.Codec<OkfitConfig, Record<string, unknown>>;

// `ConfigMerge.deep`: plain objects merge key-wise (null-prototype or not), arrays and everything
// else are atomic, an own key on `override` wins even as `undefined`, prototype keys are dropped.
const merge = (base: OkfitConfig, override: OkfitConfig): OkfitConfig =>
	ConfigMerge.deep(base as Record<string, unknown>, override as Record<string, unknown>) as OkfitConfig;

const LINT_KEY: Record<LintCode, LintTableKey> = {
	"broken-links": "broken_links",
	"missing-index": "missing_index",
	"unknown-type": "unknown_type",
	"required-key-missing": "required_key_missing",
	"field-value-unknown": "field_value_unknown",
	"require-verified-unmet": "require_verified_unmet",
	"verified-before-change": "verified_before_change",
	"family-invalid": "family_invalid",
	"computation-runtime-missing": "computation_runtime_missing",
	"footnote-source-unknown": "footnote_source_unknown",
	"footnote-undefined": "footnote_undefined",
	"log-frontmatter": "log_frontmatter",
	"actor-prefix-unknown": "actor_prefix_unknown",
	"actor-email": "actor_email",
	"verified-actor-unknown": "verified_actor_unknown",
	"legacy-timestamp": "legacy_timestamp",
	"config-unknown-key": "config_unknown_key",
	"config-okf-version-stale": "config_okf_version_stale",
	stale: "stale",
	"walk-unreadable": "walk_unreadable",
	"read-changed": "read_changed",
	"generated-at-drift": "generated_at_drift",
	"verified-drift": "verified_drift",
	"status-missing": "status_missing",
	"source-resource-missing": "source_resource_missing",
	"resource-ignored": "resource_ignored",
	"resource-untracked": "resource_untracked",
	"resource-outside-project": "resource_outside_project",
	"superseded-by-orphan": "superseded_by_orphan",
	"superseded-by-unresolved": "superseded_by_unresolved",
	"generated-missing": "generated_missing",
	"computation-missing": "computation_missing",
	"generated-at-future": "generated_at_future",
	"publication-drift": "publication_drift",
	"publication-orphan": "publication_orphan",
	"surface-unmatched": "surface_unmatched",
	"index-metadata-invalid": "index_metadata_invalid",
	"entry-ignored": "entry_ignored",
	"value-malformed": "value_malformed",
	"value-unknown": "value_unknown",
	"frontmatter-missing": "frontmatter_missing",
	"type-missing": "type_missing",
	"symlink-escape": "symlink_escape",
	"non-concept-unlisted": "non_concept_unlisted",
	"reference-not-mounted": "reference_not_mounted",
	"reference-missing": "reference_missing",
	"reference-undeclared": "reference_undeclared",
	"reference-local-only": "reference_local_only",
	"config-misplaced-key": "config_misplaced_key",
	"config-local-tracked": "config_local_tracked",
	"bundle-config-invalid": "bundle_config_invalid",
};

// D-34 defaults, keyed by the [lint] table spelling.
const DEFAULT_LINT: Required<typeof LintTable.Type> = {
	broken_links: "warn",
	missing_index: "warn",
	unknown_type: "error",
	required_key_missing: "error",
	field_value_unknown: "error",
	require_verified_unmet: "error",
	verified_before_change: "warn",
	family_invalid: "error",
	computation_runtime_missing: "error",
	footnote_source_unknown: "warn",
	footnote_undefined: "warn",
	log_frontmatter: "warn",
	actor_prefix_unknown: "info",
	actor_email: "warn",
	verified_actor_unknown: "warn",
	legacy_timestamp: "info",
	config_unknown_key: "warn",
	config_okf_version_stale: "warn",
	stale: "info",
	walk_unreadable: "warn",
	read_changed: "warn",
	generated_at_drift: "warn",
	verified_drift: "warn",
	status_missing: "off",
	source_resource_missing: "warn",
	resource_ignored: "error",
	resource_untracked: "warn",
	resource_outside_project: "info",
	superseded_by_orphan: "warn",
	superseded_by_unresolved: "warn",
	generated_missing: "warn",
	computation_missing: "warn",
	generated_at_future: "warn",
	publication_drift: "warn",
	publication_orphan: "error",
	surface_unmatched: "warn",
	index_metadata_invalid: "warn",
	entry_ignored: "warn",
	value_malformed: "warn",
	value_unknown: "warn",
	frontmatter_missing: "warn",
	type_missing: "warn",
	symlink_escape: "warn",
	non_concept_unlisted: "warn",
	reference_not_mounted: "info",
	reference_missing: "warn",
	reference_undeclared: "warn",
	reference_local_only: "info",
	config_misplaced_key: "warn",
	config_local_tracked: "warn",
	bundle_config_invalid: "error",
};

const toSeverity = (level: LintLevel): DiagnosticSeverity | "off" => (level === "warn" ? "warning" : level);

const severityFor = (config: OkfitConfig, code: LintCode): DiagnosticSeverity | "off" => {
	if (code === "unknown-type" && Object.keys(config.types ?? {}).length === 0) return "off";
	const key = LINT_KEY[code];
	return toSeverity(config.lint?.[key] ?? DEFAULT_LINT[key]);
};

/** Recursively freezes plain objects and arrays in place; leaves other values (class instances) untouched. */
const deepFreeze = <A>(value: A): A => {
	if (Array.isArray(value)) {
		for (const item of value) deepFreeze(item);
		return Object.freeze(value);
	}
	if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
		for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
		return Object.freeze(value);
	}
	return value;
};

const DEFAULTS: OkfitConfig = deepFreeze({
	bundle: { path: "okf", profile: "software-project" },
	concepts: { required: [], tags: { required: [] } },
	lifecycle: { default_stale_after: Duration.days(90) },
	actors: { humans: [] },
	lint: { ...DEFAULT_LINT },
	types: {},
	tags: {},
	extensions: {},
});

// One-shot read for tooling with a path in hand (D-29). ConfigFile.read needs
// FileSystem only (ConfigFile.ts:653-656); the wire codec already preserves
// unknown keys (contract deviation 4). errors: "all" reports every bad key (#501).
const read = (path: string): Effect.Effect<OkfitConfig, ConfigReadError, FileSystem.FileSystem> =>
	ConfigFile.read(path, { schema: OkfitConfigWire, codec: TomlCodec, parseOptions: { errors: "all" } }).pipe(
		Effect.withSpan("OkfitConfig.read", { attributes: { path } }),
	);

/**
 * The okfit config codec and its statics (spec 4.2, D-28 to D-31).
 *
 * @remarks
 * Decodes a parsed TOML table to a plain `OkfitConfig`, keeping unknown
 * top-level keys in `extensions`; encoding flattens them back so the on-disk
 * shape never carries a literal `extensions` key. `merge` is pure: plain
 * objects deep-merge, arrays and scalars in `override` replace wholesale. The
 * intended order is `DEFAULTS < profile < file`, applied by the caller (the
 * CLI resolves the profile; core cannot import `@okfit/profiles`).
 *
 * @public
 */
export const OkfitConfig: Schema.Codec<OkfitConfig, Record<string, unknown>> & {
	readonly fields: OkfitConfigFields;
	readonly DEFAULTS: OkfitConfig;
	readonly merge: (base: OkfitConfig, override: OkfitConfig) => OkfitConfig;
	readonly severityFor: (config: OkfitConfig, code: LintCode) => DiagnosticSeverity | "off";
	readonly read: (path: string) => Effect.Effect<OkfitConfig, ConfigReadError, FileSystem.FileSystem>;
} = Object.assign(OkfitConfigWire, { fields: okfitConfigFields.fields, DEFAULTS, merge, severityFor, read });

/**
 * The only service in core: the config-file service tag for okfit's TOML
 * config (D-7). Core exports the tag so `@okfit/cli` and `@okfit/mcp` share
 * one identity; the layer (`ConfigFile.layer` with the spec 4.1 resolvers and
 * XDG fallback) is built by the CLI, never here (D-29).
 *
 * @remarks
 * Shape is `ConfigFileShape<OkfitConfig>`: `load`, `loadFrom`, `discover`,
 * `loadOrDefault`, `validate`, `write(value, path)` (used by `okfit init`), `save`, `update`.
 *
 * @public
 */
export class OkfitConfigFile extends ConfigFile.Service<OkfitConfigFile, OkfitConfig>()(
	"@okfit/core/OkfitConfigFile",
) {}
