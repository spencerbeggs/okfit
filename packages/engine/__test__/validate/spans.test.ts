import { assert, describe, it } from "@effect/vitest";
import { Git } from "@effected/git";
import { GitHistory } from "@okfit/profiles";
import { DateTime, Effect, Layer, Option, Tracer } from "effect";
import { selectBundles } from "../../src/config/set.js";
import { run } from "../../src/validate/run.js";
import { runSet } from "../../src/validate/runSet.js";
import { ROOT, SEED, moduleConcept, sessionConfig, sessionPlatform } from "../utils/bundle.js";
import { captureSpans, endedNamed } from "../utils/captureSpans.js";
import { withDir } from "../utils/git.js";
import { TestPlatform } from "../utils/platform.js";
import { setAt, writeTree } from "../utils/set.js";

const now = DateTime.makeUnsafe("2026-09-05T00:00:00Z");
const SKIP = { skipProvenance: true, skipUntracked: true } as const;
const MARKER = "ZZ-LEAK-MARKER";

const platform = Layer.mergeAll(Git.layer, GitHistory.layer).pipe(Layer.provideMerge(TestPlatform));

const CONCEPT = "---\ntype: Note\ntitle: Idea\ndescription: An idea.\nstatus: stable\n---\n\n# Idea\n\nAn idea.\n";
/** A concept whose body (not its frontmatter) carries the marker. */
const LEAKY = `---\ntype: Note\ntitle: Idea\ndescription: An idea.\nstatus: stable\n---\n\n# Idea\n\n${MARKER} in the body.\n`;
const OWN = (extra: string): string => `[bundle]\npath = "."\n${extra}`;

/** Resolves and validates the whole set of the project at `dir`, returning every span that ended on the way. */
const validateSetCapturing = (dir: string) =>
	Effect.gen(function* () {
		const { tracer, ended } = captureSpans();
		yield* Effect.gen(function* () {
			const set = yield* setAt(dir);
			const bundles = yield* selectBundles(set, Option.none());
			yield* runSet({ set, bundles, now, ...SKIP });
		}).pipe(Effect.provide(platform), Effect.provideService(Tracer.Tracer, tracer));
		return ended;
	});

describe("validate spans", () => {
	it.effect("a validate run ends Validate.run with its counts", () =>
		Effect.gen(function* () {
			const { tracer, ended } = captureSpans();
			// Three concepts; the third links to a file the bundle does not hold, so the run reports something.
			const seed = { ...SEED, [`${ROOT}/c.md`]: moduleConcept("C", "See [gone](gone.md).") };
			const result = yield* run({
				root: ROOT,
				projectRoot: "/repo",
				config: sessionConfig(),
				profile: Option.none(),
				now,
				bundleName: "kit",
				...SKIP,
			}).pipe(Effect.provide(sessionPlatform(seed)), Effect.provideService(Tracer.Tracer, tracer));
			const diagnostics =
				result.report.conformance.length + result.report.lint.length + result.profileDiagnostics.length;
			// The control: a clean bundle would record a zero that any constant satisfies.
			assert.isAbove(diagnostics, 0);
			const spans = endedNamed(ended, "Validate.run");
			assert.strictEqual(spans.length, 1);
			const attributes = spans[0]?.attributes;
			assert.strictEqual(attributes?.get("okfit.bundle.name"), "kit");
			assert.strictEqual(attributes?.get("okfit.documents.count"), 3);
			assert.strictEqual(attributes?.get("okfit.diagnostics.count"), diagnostics);
		}),
	);

	it.effect("a set run ends Validate.runSet over each bundle's Validate.run", () =>
		withDir("okfit-spans-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": '[bundles.aa]\npath = "aa"\n[bundles.bb]\npath = "bb"\n',
					"aa/okfit.toml": OWN('profile = "none"\n'),
					"bb/okfit.toml": OWN('profile = "none"\n'),
					"aa/index.md": "# Index\n",
					"bb/index.md": "# Index\n",
					"aa/notes/idea.md": CONCEPT,
					"bb/notes/idea.md": CONCEPT,
				});
				const ended = yield* validateSetCapturing(dir);
				const sets = endedNamed(ended, "Validate.runSet");
				const runs = endedNamed(ended, "Validate.run");
				assert.strictEqual(sets.length, 1);
				assert.strictEqual(sets[0]?.attributes.get("okfit.bundles.count"), 2);
				assert.deepStrictEqual(runs.map((span) => span.attributes.get("okfit.bundle.name")).sort(), ["aa", "bb"]);
				// A parent ends after its children: the set's span is the last of the validate spans.
				const order = ended.map((span) => span.name).filter((name) => name.startsWith("Validate."));
				assert.strictEqual(order[order.length - 1], "Validate.runSet");
				// The two resolvers are spans of their own, with nothing recorded but the outcome.
				for (const name of ["ProjectConfig.resolve", "BundleSet.resolve"]) {
					const resolvers = endedNamed(ended, name);
					assert.strictEqual(resolvers.length, 1, name);
					assert.deepStrictEqual(
						resolvers.map((span) => span.attributes.size),
						[0],
						`${name} records no attribute`,
					);
				}
			}),
		),
	);

	it.effect("no span attribute holds a path or document text", () =>
		withDir("okfit-spans-", (dir) =>
			Effect.gen(function* () {
				// A mounted bundle whose directory name and whose one document both carry the marker.
				yield* writeTree(dir, {
					"okfit.toml": `[bundles.mm]\npath = "${MARKER}"\n`,
					[`${MARKER}/okfit.toml`]: OWN('profile = "none"\n'),
					[`${MARKER}/index.md`]: "# Index\n",
					[`${MARKER}/notes/idea.md`]: LEAKY,
				});
				const ended = yield* validateSetCapturing(dir);
				// The control: the spans of the validate path were captured, with attributes to check.
				const names = new Set(ended.map((span) => span.name));
				for (const name of ["ProjectConfig.resolve", "BundleSet.resolve", "Validate.runSet", "Validate.run"]) {
					assert.isTrue(names.has(name), `${name} was not captured: ${[...names].join(", ")}`);
				}
				// okfit's own spans only: a kit span (`effected.` prefix) records `file.path` as the caller gave it, and the
				// caller's paths are absolute.
				const own = ended.filter((span) => !span.name.startsWith("effected."));
				const entries = own.flatMap((span) =>
					[...span.attributes].map(([key, value]) => ({ span: span.name, key, value })),
				);
				assert.isAbove(entries.length, 0);
				const offences = entries
					.map(({ span, key, value }) => ({
						where: `${span} ${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`,
						value,
					}))
					.filter(({ where, value }) => where.includes(MARKER) || (typeof value === "string" && value.startsWith("/")))
					.map(({ where }) => where);
				// Joined, so a failure prints every offending attribute with its span.
				assert.strictEqual(offences.join("\n"), "");
			}),
		),
	);
});
