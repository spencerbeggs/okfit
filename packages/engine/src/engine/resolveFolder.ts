import type { ConfigReadError } from "@effected/config-file";
import type { OkfitConfig } from "@okfit/core";
import type { PlatformError } from "effect";
import { Effect, Equal, FileSystem, Option, Path, Result } from "effect";
import { provideConfig } from "../config/layer.js";
import { localConfigPath } from "../config/local.js";
import type { ProjectConfigFile } from "../config/resolve.js";
import {
	projectFilePathOf,
	readLocalConfigFile,
	readProjectConfigFile,
	resolveProjectConfigFrom,
} from "../config/resolve.js";
import type { ConfigReader } from "../config/set.js";
import { BundleSetConfigError, resolveBundleSetWith } from "../config/set.js";
import type { ConfigPathNotFoundError } from "../errors.js";
import { ConfigMalformedError } from "../errors.js";
import type { ConfigFilesShape, ConfigRole } from "./configFiles.js";
import { decodeWhileSettled, textOf } from "./configFiles.js";
import type { FolderServices } from "./Engine.js";
import type { FolderError, FolderInput, FolderState } from "./events.js";

/**
 * What one event does to the config files on record, applied in the event's one apply turn.
 *
 * @internal
 */
export type ConfigAction =
	| {
			readonly _tag: "accept";
			readonly role: ConfigRole;
			readonly path: string;
			readonly text: string;
			readonly value: OkfitConfig;
	  }
	| {
			readonly _tag: "reject";
			readonly role: ConfigRole;
			readonly path: string;
			readonly text: string;
			readonly message: string;
			readonly cause: unknown;
	  }
	| { readonly _tag: "remove"; readonly path: string };

/**
 * The files one folder's resolution read: the config files it answers for.
 *
 * @internal
 */
export interface FolderRecord {
	/** The project file in force, and the local override beside it: the consumer's own files. */
	readonly project: Option.Option<string>;
	readonly local: Option.Option<string>;
	/** The files of the set (checkout roots, bundles' own) that the set resolver read, after it placed them. */
	readonly reads: ReadonlySet<string>;
}

/**
 * Every file a record names: the project file, the local override and the bundle files read.
 *
 * @internal
 */
export const pathsOf = (record: FolderRecord): ReadonlySet<string> =>
	new Set([...Option.toArray(record.project), ...Option.toArray(record.local), ...record.reads]);

/**
 * What resolving one folder came to: the state, the record behind it, and the project file it was resolved from.
 *
 * @internal
 */
export interface SettledFolder {
	readonly state: FolderState;
	readonly record: FolderRecord;
	readonly lastProject: Option.Option<ProjectConfigFile>;
}

// -- one folder's resolution ------------------------------------------------------------------------------------------

type DiscoveryError = ConfigReadError | ConfigPathNotFoundError | ConfigMalformedError | PlatformError.PlatformError;
type Discovery = Result.Result<Option.Option<ProjectConfigFile>, DiscoveryError>;

type Decoded =
	| { readonly ok: true; readonly value: OkfitConfig }
	| { readonly ok: false; readonly error: ConfigMalformedError };

/** What one of the consumer's own config files (the project file, its local override) said about itself. */
interface Verdict {
	readonly role: "project" | "local";
	readonly path: string;
	readonly decoded: Decoded;
	/**
	 * The text this read can be recorded under: `Some` for a read of text that is new, or that has a rejection on record;
	 * `None` when the text is already on record, or the file moved while it was read (so nothing from the read is
	 * recorded).
	 */
	readonly text: Option.Option<string>;
	/** Decodes, and is accepted only if the set it makes can exist. */
	readonly tentative: boolean;
}

interface ProjectVerdict extends Verdict {
	readonly file: Option.Option<ProjectConfigFile>;
}

/** What discovery answered for one file. */
interface ProjectAnswer {
	readonly decoded: Decoded;
	readonly file: Option.Option<ProjectConfigFile>;
}

/** What one attempt at a set made: the resolved config, the set, and the bundle files its resolution read. */
interface Made {
	readonly resolved: Extract<FolderState, { readonly _tag: "Resolved" }>["resolved"];
	readonly set: Extract<FolderState, { readonly _tag: "Resolved" }>["set"];
	readonly reads: ReadonlySet<string>;
}

const NO_READS: ReadonlySet<string> = new Set();

/**
 * What a folder was resolved to before: its state and the project file that state was resolved from.
 *
 * @internal
 */
export interface Prior {
	readonly state: Option.Option<FolderState>;
	readonly lastProject: Option.Option<ProjectConfigFile>;
}

/**
 * Runs `decode` between two reads of `file`: the text it decoded, when both reads agree, and `None` when the file
 * moved (or went) meanwhile, so a decode of one text is never recorded under another.
 */
const settled = <A, R>(file: string, decode: Effect.Effect<A, never, R>) =>
	Effect.gen(function* () {
		const before = yield* textOf(file);
		if (Option.isNone(before)) return { answer: yield* decode, text: Option.none<string>() };
		return yield* decodeWhileSettled(file, before.value, decode);
	});

const bad = (error: ConfigMalformedError): Decoded => ({ ok: false, error });

/**
 * Resolves one folder from the last good values of its config files. Every failure that is not a rejection is the
 * effect's failure; a rejection is an action on the record, and the folder falls back to last good values.
 *
 * @internal
 */
export const resolveFolder = (
	configFiles: ConfigFilesShape,
	input: FolderInput,
	prior: Prior,
): Effect.Effect<
	{ readonly settled: Option.Option<SettledFolder>; readonly actions: ReadonlyArray<ConfigAction> },
	never,
	FolderServices
> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const resolveInput = input.resolve;
		const absolute = (file: string) => path.resolve(resolveInput.cwd, file);
		const actions: Array<ConfigAction> = [];
		const discover = readProjectConfigFile.pipe(
			provideConfig({ explicitConfigPath: resolveInput.explicitConfigPath, discoveryCwd: input.discoveryCwd }),
		);

		/** Whether the text of `file` is new or has a rejection on record; `text` is what a record of it would use. */
		const examine = <A>(file: string, first: Option.Option<A>, run: Effect.Effect<A, never, FolderServices>) =>
			Effect.gen(function* () {
				const rejection = configFiles.rejection(file);
				if (!(yield* configFiles.differs(file))) {
					return {
						answer: Option.isSome(first) ? first.value : yield* run,
						text: Option.map(rejection, (r) => r.text),
					};
				}
				return yield* settled(file, run);
			});

		const rejectIfBad = (verdict: Verdict) => {
			if (!verdict.decoded.ok && Option.isSome(verdict.text)) {
				const { error } = verdict.decoded;
				actions.push({
					_tag: "reject",
					role: verdict.role,
					path: verdict.path,
					text: verdict.text.value,
					message: error.message,
					cause: error.cause,
				});
			}
		};

		let projectVerdict: ProjectVerdict | undefined;
		let localVerdict: Verdict | undefined;
		/** The record of the files read now: the bundle files are those of the one attempt whose set is in force, if any. */
		const recordNow = (reads: ReadonlySet<string> = NO_READS): FolderRecord => ({
			project: Option.fromNullishOr(projectVerdict?.path),
			local: Option.fromNullishOr(localVerdict?.path),
			reads,
		});

		const body = Effect.gen(function* () {
			// 1. The project file.
			const probe: Discovery = yield* Effect.result(discover);
			const malformed =
				Result.isFailure(probe) && probe.failure instanceof ConfigMalformedError ? probe.failure : undefined;
			if (Result.isFailure(probe) && malformed === undefined) return yield* Effect.fail(probe.failure);
			/** What discovery answered for the file at `at`; `None` when it answered for another file, or for none. */
			const projectAnswer = (found: Discovery, at: string): Option.Option<ProjectAnswer> => {
				if (Result.isSuccess(found)) {
					const file = found.success;
					return Option.isSome(file) && absolute(file.value.path) === at
						? Option.some({ decoded: { ok: true, value: file.value.value }, file })
						: Option.none();
				}
				const { failure } = found;
				return failure instanceof ConfigMalformedError && absolute(failure.path) === at
					? Option.some({ decoded: bad(failure), file: Option.none() })
					: Option.none();
			};
			const projectAt: Option.Option<string> =
				malformed !== undefined
					? Option.some(absolute(malformed.path))
					: Result.isSuccess(probe)
						? Option.map(probe.success, (file) => absolute(file.path))
						: Option.none();
			if (Option.isSome(projectAt)) {
				const at = projectAt.value;
				const first = projectAnswer(probe, at);
				const examined = yield* examine(at, Option.some<Discovery>(probe), Effect.result(discover));
				// A decode that found another file, or none, under a changed file is a file that moved: the first read stands.
				const second = projectAnswer(examined.answer, at);
				const mine = Option.isSome(second) ? second : first;
				const text = Option.isSome(second) ? examined.text : Option.none<string>();
				if (Option.isSome(mine)) {
					projectVerdict = {
						role: "project",
						path: at,
						decoded: mine.value.decoded,
						text,
						tentative: mine.value.decoded.ok && Option.isSome(text),
						file: mine.value.file,
					};
					rejectIfBad(projectVerdict);
				}
			}

			/**
			 * What is in force for a file: its decode when that is good and either not yet judged or the only value there is,
			 * else the last good value. `demoted`: the set the decode makes cannot exist, so the decode does not count.
			 */
			const inForce = (verdict: Verdict, demoted: boolean): Option.Option<OkfitConfig> => {
				const good = configFiles.lastGood(verdict.path);
				const { decoded } = verdict;
				return decoded.ok && !demoted && (verdict.tentative || Option.isNone(good)) ? Option.some(decoded.value) : good;
			};
			const fallbackProject = (): Option.Option<ProjectConfigFile> =>
				Option.map(prior.lastProject, (last) => ({
					...last,
					value: Option.getOrElse(configFiles.lastGood(absolute(last.path)), () => last.value),
				}));
			const projectFile = (demoted: boolean): Option.Option<ProjectConfigFile> => {
				const verdict = projectVerdict;
				if (verdict === undefined) return Option.none();
				const value = inForce(verdict, demoted);
				return verdict.decoded.ok && Option.isSome(verdict.file) && Option.isSome(value)
					? Option.some({ ...verdict.file.value, value: value.value })
					: fallbackProject();
			};
			const localFile = (demoted: boolean): Option.Option<{ readonly path: string; readonly value: OkfitConfig }> => {
				const verdict = localVerdict;
				return verdict === undefined
					? Option.none()
					: Option.map(inForce(verdict, demoted), (value) => ({ path: verdict.path, value }));
			};

			// Without a last good project file there is nothing to fall back to: the folder fails with today's error.
			const projectFailure = (): Option.Option<ConfigMalformedError> => {
				const decoded = projectVerdict?.decoded;
				return decoded !== undefined && !decoded.ok && Option.isNone(projectFile(false))
					? Option.some(decoded.error)
					: Option.none();
			};

			// 2. The local override beside the project file in force.
			const projectPath = projectFilePathOf(resolveInput, projectFile(false), path);
			if (projectPath !== undefined && resolveInput.noLocal !== true) {
				const at = localConfigPath(projectPath);
				if (yield* fs.exists(at)) {
					const examined = yield* examine(at, Option.none(), Effect.result(readLocalConfigFile(projectPath)));
					const { answer } = examined;
					if (Result.isSuccess(answer)) {
						if (Option.isSome(answer.success)) {
							localVerdict = {
								role: "local",
								path: at,
								decoded: { ok: true, value: answer.success.value.value },
								text: examined.text,
								tentative: Option.isSome(examined.text),
							};
						}
					} else if (answer.failure instanceof ConfigMalformedError) {
						const { failure } = answer;
						// `readLocalConfigFile` is given the absolute `projectPath` and reads the absolute `at`, so its errors name
						// absolute paths; both sides are resolved the way the project file's are anyway, so a spelling never decides.
						const blamed = absolute(failure.path);
						if (blamed === at) {
							localVerdict = {
								role: "local",
								path: at,
								decoded: bad(failure),
								text: examined.text,
								tentative: false,
							};
							rejectIfBad(localVerdict);
						} else if (blamed === projectPath) {
							// The merged decode blames the project file. A project file already rejected keeps its rejection; a
							// project file that decoded alone is rejected for what the merge says. The local file is not
							// rejected: its last good value stays.
							localVerdict = { role: "local", path: at, decoded: bad(failure), text: Option.none(), tentative: false };
							if (projectVerdict?.decoded.ok === true) {
								const text = Option.isSome(projectVerdict.text)
									? projectVerdict.text
									: yield* textOf(projectVerdict.path);
								projectVerdict = { ...projectVerdict, decoded: bad(failure), text, tentative: false };
								rejectIfBad(projectVerdict);
							}
						} else {
							return yield* Effect.fail(failure);
						}
					} else {
						return yield* Effect.fail(answer.failure);
					}
				}
			}
			const verdicts = [projectVerdict, localVerdict].filter((verdict): verdict is Verdict => verdict !== undefined);
			/**
			 * A resolution that comes to what is already in force keeps the state object it had, so nothing downstream sees
			 * a change; the record and the project file are still the ones this resolution read.
			 */
			const resolved = (made: Made, project: Option.Option<ProjectConfigFile>): SettledFolder => {
				const held = Option.filter(prior.state, (state) => state._tag === "Resolved");
				const same =
					Option.isSome(held) &&
					held.value._tag === "Resolved" &&
					Equal.equals(held.value.resolved, made.resolved) &&
					Equal.equals(held.value.set, made.set);
				return {
					state:
						same && Option.isSome(held) ? held.value : { _tag: "Resolved", resolved: made.resolved, set: made.set },
					record: recordNow(made.reads),
					lastProject: project,
				};
			};
			const failed = (error: FolderError): SettledFolder => ({
				state: { _tag: "Failed", error },
				record: recordNow(),
				lastProject: prior.lastProject,
			});

			const attempt = (
				project: Option.Option<ProjectConfigFile>,
				local: Option.Option<{ readonly path: string; readonly value: OkfitConfig }>,
			) =>
				Effect.gen(function* () {
					// The files this attempt reads are its own: a folder records them only if its set is the one in force.
					const reads = new Set<string>();
					const reader: ConfigReader = (file) => {
						reads.add(file);
						return configFiles.read("bundle", file);
					};
					const config = yield* resolveProjectConfigFrom(resolveInput, project, local);
					return { resolved: config, set: yield* resolveBundleSetWith(config, reader), reads } satisfies Made;
				});

			const missing = projectFailure();
			if (Option.isSome(missing)) return failed(missing.value);

			// 3. The set the files in force describe.
			const project = projectFile(false);
			const first = yield* Effect.result(attempt(project, localFile(false)));
			if (Result.isSuccess(first)) {
				for (const verdict of verdicts) {
					if (verdict.decoded.ok && verdict.tentative && Option.isSome(verdict.text)) {
						actions.push({
							_tag: "accept",
							role: verdict.role,
							path: verdict.path,
							text: verdict.text.value,
							value: verdict.decoded.value,
						});
					}
				}
				return resolved(first.success, project);
			}
			if (!(first.failure instanceof BundleSetConfigError)) return yield* Effect.fail(first.failure);

			// 4. A set that cannot exist: the files whose text is new are rejected whole, and the last good values stand.
			const error = first.failure;
			const changedFiles = verdicts.filter((verdict) => verdict.tentative && Option.isSome(verdict.text));
			if (changedFiles.length === 0) return failed(error);
			for (const verdict of changedFiles) {
				if (Option.isSome(verdict.text)) {
					actions.push({
						_tag: "reject",
						role: verdict.role,
						path: verdict.path,
						text: verdict.text.value,
						message: error.message,
						cause: error,
					});
				}
			}
			const demotedProject = changedFiles.some((verdict) => verdict.role === "project");
			const fallback = projectFile(demotedProject);
			if (demotedProject && Option.isNone(fallback)) return failed(error);
			const second = yield* Effect.result(
				attempt(fallback, localFile(changedFiles.some((verdict) => verdict.role === "local"))),
			);
			if (Result.isSuccess(second)) return resolved(second.success, fallback);
			if (second.failure instanceof BundleSetConfigError) return failed(second.failure);
			return yield* Effect.fail(second.failure);
		});

		const done = yield* Effect.result(body);
		if (Result.isSuccess(done)) return { settled: Option.some(done.success), actions };
		// 5. Not a rejection: a folder that was resolved stays as it was, one that was not fails with the error.
		const stays = Option.isSome(prior.state) && prior.state.value._tag === "Resolved";
		return {
			settled: stays
				? Option.none()
				: Option.some<SettledFolder>({
						state: { _tag: "Failed", error: done.failure },
						record: recordNow(),
						lastProject: prior.lastProject,
					}),
			actions,
		};
	});
