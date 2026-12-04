import { contextEnvelope } from "@okfit/engine";
import { Effect, Option } from "effect";
import { Tool } from "effect/ai";
import { McpToolError } from "../errors.js";
import { isBundleRefusal } from "../internal/bundleRefusal.js";
import { resolveSet, selectEntry } from "../internal/servedSet.js";
import { withoutUnsafe } from "../internal/untrustedText.js";
import type { DescribeVocabularyParams } from "../schema/tools.js";
import { DescribeVocabularySuccess, DescribeVocabularyParams as Params } from "../schema/tools.js";

const DESCRIPTION =
	"Returns one bundle's resolved okfit configuration: project root, bundle root, active profile, agent actor, every concept type and tag the config declares, and docs_presets, the active profile's Surface templates (empty without a profile). Takes an optional bundle name; default the project's own bundle. Call this first, before filtering or writing any concept, to learn which names exist.";

/**
 * No `dependencies`: since Effect 4.1 a declared dependency becomes a
 * per-request `McpRequest<"Requires", S>` requirement. The platform services
 * the handler needs are captured once when `ToolsLayer` builds instead
 * (`toolkit.ts`), so the handler's own requirement channel is `never`.
 *
 * @public
 */
export const describeVocabulary = Tool.make("describe_vocabulary", {
	description: DESCRIPTION,
	parameters: Params,
	success: DescribeVocabularySuccess,
	failure: McpToolError,
})
	.annotate(Tool.Title, "Describe okfit vocabulary")
	.annotate(Tool.Readonly, true)
	.annotate(Tool.Idempotent, true)
	.annotate(Tool.OpenWorld, false);

/** @public */
export const handleDescribeVocabulary = (projectRoot: string, params: DescribeVocabularyParams) =>
	Effect.gen(function* () {
		// The config and the set are enough: describing a bundle never loads it.
		const entry = yield* selectEntry(yield* resolveSet(projectRoot), params.bundle, { allowAbsentOwn: true });
		if (isBundleRefusal(entry)) return entry;
		const envelope = contextEnvelope({
			projectRoot: entry.projectRoot,
			bundleRoot: entry.root,
			configPath: entry.configPath ?? null,
			profile: Option.match(entry.profile, { onNone: () => null, onSome: (p) => p.name }),
			profileRequested: entry.profileName,
			indexPath: "",
			indexExists: false,
			config: entry.config,
		});
		const docsPresets = Option.match(entry.profile, { onNone: () => [], onSome: (p) => p.docsPresets });
		return {
			ok: true as const,
			bundle: entry.name,
			project_root: withoutUnsafe(envelope.project_root),
			bundle_root: withoutUnsafe(entry.root),
			config_path: envelope.config_path === null ? null : withoutUnsafe(envelope.config_path),
			profile: envelope.profile,
			profile_requested: envelope.profile_requested,
			agent: envelope.actors.agent,
			types: envelope.types,
			tags: envelope.tags,
			docs_presets: docsPresets.map((preset) => ({
				name: preset.name,
				description: preset.description,
				additive: preset.additive,
				surfaces: preset.surfaces.map((s) => ({ file: s.file, frontmatter: s.frontmatter, body: s.body })),
			})),
		};
	});
