import { ErrorText } from "@effected/kit";
import { ToolRefusal } from "@effected/mcp-kit";
import type { LoadedBundle, OkfitConfig } from "@okfit/core";
import type { ConceptSignal } from "@okfit/profiles";
import { Trust } from "@okfit/profiles";
import type { DateTime } from "effect";
import { Effect } from "effect";
import type { Digest } from "effect/crypto";
import { untrustedLine } from "./untrustedText.js";

/**
 * `Trust.signals` with its platform failure (a concept file unreadable while
 * hashing) collapsed to the tools' one declared failure, a `ToolRefusal`.
 *
 * @internal
 */
export const toolSignals = (
	bundle: LoadedBundle,
	config: OkfitConfig,
	now: DateTime.Utc,
): Effect.Effect<Map<string, ConceptSignal>, ToolRefusal, Digest.Digest> =>
	Trust.signals(bundle, config, now).pipe(
		Effect.mapError((cause) =>
			ToolRefusal.refuse(untrustedLine(ErrorText.describe(cause)), {
				hint: "A concept file could not be read to check its verification; retry once the bundle is readable.",
			}),
		),
	);
