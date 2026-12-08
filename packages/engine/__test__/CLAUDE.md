# Test Directory

The root `vitest.config.ts` lists this package as a Vitest project. Tests live here in
`__test__/`, not co-located in `src/`.

## Directory Structure

```text
__test__/
  config/              # config/anchor.ts, config/layer.ts, config/resolve.ts
  context/             # context/run.ts
  engine/              # engine/{configFiles,bundleLayer,bundleStep,folders,folderStaging,folderValidate,render,run}.test.ts
                        # (bundleStep.test.ts: a pinned bundle driven as a document session, through `dispatch`: buffers, disk changes,
                        # supersession, interruption, `configPath`, and the `migrationTarget` report and `planMigration`)
                        # (folderStaging.test.ts: a resolution stages its config reads and records them only once its outcome
                        # is known);
                        # engine/parity.int.test.ts pins the engine's validate report to runSet's; engine/run.test.ts
                        # pins the folder run recipe (resolveFolderSet, runEntries) to runSet, in value and in failure,
                        # and openDocuments (the call's documents as open buffers: the path errors of provideDocuments, nothing
                        # dispatched on failure or for an empty list, the run reads the buffer)
  external/            # external/ExternalReferences.ts
  facts/               # facts/{FactGraph,cycleRecovery,failure,family,loopDetection,loopFailure,loopFuzz,removeSource,snapshot}.test.ts
                        # (removeSource.test.ts: a source and the members that read only it leave the registry; a read of a
                        # removed source is a defect; the registry drops a node on its next scheduler turn, so await `macrotask`),
                        # facts/registryPins.test.ts (one pin per
                        # upstream effect/reactivity behaviour the contract relies on), facts/scale.test.ts (counts, never time)
  init/                # init/scaffold.ts
  migrate/             # migrate/characterization.test.ts pins today's root-fallback reading and report sources
                        # migrate/{findings,fix}.test.ts: the report and the two safe fixes
                        # (phase 4; Tasks 3, 5, 6, 8 flip the marked lines)
  overlay/             # overlay/{layer,documents}.ts
  session/             # session/{concept,diff,range}.ts
  render/              # render/{context,exit,json,sort,sync}.ts (context.ts and sync.ts
                        # cover only the envelope halves this package owns)
  sync/                # sync/{generated,index,log,write}.ts, sync/run.ts
  validate/            # validate/run.ts; validate/spans.test.ts pins the validate path's spans with the kit's
                        # `SpanCapture` (`@effected/plugin/testing`); never hand-write a capturing tracer
  verify/              # verify/{locate,splice}.ts; verify/currency.test.ts pins today's verify-then-sync
                        # sequence (generated.at lands after the verification; Tasks 2, 5, 7 flip marked lines)
  utils/               # Shared mocks, helpers, and type utilities (platform.ts: TestPlatform =
                        # NodeServices.layer + NodeCrypto.layerDigest, since NodeServices carries no crypto;
                        # engine.ts, folders.ts, folderValidate.ts and parity.ts build engines and reports;
                        # configFiles.ts: makeReadingFiles, a config-files component whose read stages one file and applies
                        # it as a resolution would, and watchedVolume, which counts reads of a file)
  fixtures/            # Static test data and fixture files (bundles.ts: the in-memory v0.3, v0.2,
                        # undeclared and one-defect ERROR_PROJECTS seeds; mount with utils/bundle.ts's mountProject;
                        # folders.ts, folderValidate.ts and engine/ hold the folder and set trees;
                        # json/engine-parity-*.json are the stored reports parity.int.test.ts compares)
  *.test.ts            # Package-level tests (fixtures.test.ts pins what each seed means; boundaries.test.ts (it also reads
                        # the built `dist/prod/npm/pkg/index.d.ts`, so `pnpm build` first), errors.test.ts,
                        # platform.test.ts, smoke.test.ts)
```

There is no `e2e/` or `integration/` tier here: `@okfit/engine` exposes a
library barrel, never a bin, so its own tests never spawn a child process.
End-to-end coverage of the assembled program lives in `@okfit/cli`'s and
`@okfit/mcp`'s own `__test__/e2e` suites, against the real built bins.

## Rules

- **A tag comes from the file, not its name.** A `*.e2e.test.ts` or
  `*.int.test.ts` file starts with a `@module-tag e2e` or `@module-tag int`
  comment. Without it the tests fall back to the five-second timeout and, for
  e2e, lose the CI retries. Keep the suffix and the comment in step.
- **`utils/` and `fixtures/` are excluded from the project's `include`.** Put shared
  mocks, test helpers, builder functions, and type utilities in `utils/`. Put
  static data (fixture bundles, sample config files) in `fixtures/`.
- **Never put test files in `src/`.** All tests belong in `__test__/`.
- **Never inline large test data in test files.** Extract it to `fixtures/`.
- **Never define shared mocks or helper functions in test files.** Extract
  them to `utils/` so other tests can reuse them.
- **`@effect/vitest` throughout; `expect` is banned (K-42).** Use `it`,
  `it.effect`, `describe`, and `assert` from `@effect/vitest`, never `expect`
  from plain `vitest`.
- **`boundaries.test.ts`'s `process`/`node:process` scan allowlists no file
  at all.** Unlike `@okfit/cli`'s and `@okfit/lsp`'s own
  `SourceBoundary`-based scans (`@effected/workspaces/testing`), which
  allowlist `bin.ts`, `main.ts`, `commands/*`, and a handful of other files,
  this package's scan runs both the `"process"` and `"node:process"` rules
  with no `allow` list and fails on any file under `engine/src` that reads
  `process` -- whether as a bare `process.x` reference or as a
  `node:process`/`process` module import -- since the `"process"` rule alone
  does not catch the latter. `src/version.ts` needs no entry:
  `SourceBoundary`'s `process` rule exempts `process.env.__PACKAGE_VERSION__`
  unconditionally, since the bundler replaces it with a string literal at
  build time (K-32), the same carve-out cli and mcp document for their own
  `version.ts`. Do not widen it -- a real `process` read belongs in a
  front end, never in the shared engine. The K-9 check (no `App`/`AppStore`/`AppCache` imported from
  `@effected/app`; `AppConfig` is allowed, `config/layer.ts` uses it) is a
  second `SourceBoundary` rule in the same file, `{ forbidImportedNames:
  { from: "@effected/app", names: [...] } }`. The lexer does not see a name
  taken from a dynamic `import()`/`require()` or a computed member
  (`m["App"]`); the retired regex scanner missed those too. A default
  import is forbidden only by listing `"default"` in `names`.
