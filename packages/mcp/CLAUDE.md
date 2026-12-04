# @okfit/mcp

The `okfit-mcp` bin: an MCP server over stdio, built on `@effected/mcp-kit`'s
`McpStdio`/`McpToolkit` (themselves built on `effect/ai`'s
`McpServer`), exposing eight tools (seven read-only, plus `apply_migration_fixes`) and the
bundle index plus one resource per concept against an OKF bundle. Only
`apply_migration_fixes` writes: the two safe OKF 0.3 migration fixes, inside the
bundle, never `generated.at`, `verified` or the config. Every other tool and
resource only reads — `validate_bundle` spawns read-only `git log`/`git show` for
one lint, but a read is not a write (S-16). See [okfit's front ends build on
@effected/{engine,cli,mcp} rather than hand-rolled
equivalents](../../okf/decisions/effected-kit-adoption.md)
for what moved from a hand-rolled equivalent to the kit.

## Layout

```text
src/
  bin.ts                       -- the shebang entry point: imports and awaits main()
  main.ts                      -- McpGuard.run crash guards (@effected/mcp-kit/guard, policy
                                   exitBeforeConnect), OkfitPlatform (@okfit/engine),
                                   McpStdio.launch/.teardown run by the guard.
                                   onRejection is exitBeforeConnect, not the skill's
                                   canonical "log": a rejection before the server is
                                   serving means a broken boot, and logging it would
                                   leave a server that never answers; once serving,
                                   both policies log and keep going
  index.ts                     -- programmatic barrel (ServerLayer, schemas, errors)
  version.ts                   -- MCP_VERSION, read from process.env.__PACKAGE_VERSION__, a
                                   build-time constant the bundler injects -- never a
                                   package.json import, which would report engine's version
                                   for anything that moved there. It is what `initialize`
                                   reports; validate_bundle's envelope names the engine as
                                   engine_version and the launching meta-package as
                                   distribution (okf/decisions/comparable-version.md)
  server.ts                    -- ServerLayer: McpToolkit.layer + resource layers passed as
                                   McpStdio.layer's `registrations` (both @effected/mcp-kit)
  toolkit.ts                   -- OkfitToolkit = Toolkit.make(...eight tools); ToolsLayer captures
                                   ToolServices and the write tool's Semaphore once at build
  errors.ts                    -- McpToolError = @effected/mcp-kit's ToolRefusal, plus
                                   @effected/kit's Remediation
  schema/
    ConceptSummary.ts          -- the one shared concept summary schema
    tools.ts                   -- per-tool Parameters/Success structs
  tools/
    describeVocabulary.ts      -- Tool.make + handler, one file per tool
    applyMigrationFixes.ts     -- the one write tool: plans and writes the two safe fixes
    listBundles.ts             -- list_bundles: the set's bundles as rows (a bundle that is not mounted or fails to load is a row)
    listConcepts.ts
    getConcept.ts
    conceptNeighbors.ts
    staleReport.ts
    validateBundle.ts
  resources/
    conceptResource.ts         -- okf://concept/<id>, one static resource per concept at boot; each read is confined (core readConfinedString)
    indexResource.ts           -- okf://index, re-read from disk on every call, confined
    bundlesResource.ts         -- okf://bundles, the list_bundles payload as JSON, computed on each read
  internal/
    projectRoot.ts             -- resolveMcpProjectRoot(env, cwd): @effected/kit's
                                   LaunchContext.projectDir over the env precedence, called
                                   once from main.ts with process.env/process.cwd()
    servedSet.ts               -- the seam: resolveSet resolves the engine's BundleSet per call, selectEntry
                                   chooses one bundle (`chooseBundle`, preferOwn), loadContext loads it. The own
                                   bundle declared but absent stays a `ToolRefusal`; every other selection
                                   problem is a `BundleRefusalEnvelope`
    bundleRefusal.ts           -- the selection refusals as data (BundleRequired, UnknownBundle, BundleNotMounted,
                                   BundleInvalid, NoBundles, ConflictingInputs): an `ok: false` envelope member
                                   of a tool's `success`, never `isError`
    bundleList.ts              -- bundleList: the engine's describeBundle and runContextSet rows, each present bundle loaded on its own; DESCRIPTION_CAP
    resolveNow.ts              -- optional ISO `now` argument else the Effect clock
```

No tool declares `dependencies`: since Effect 4.1 a declared dependency
becomes a per-request `McpRequest<"Requires", S>` requirement that a plain
`Layer.provide` cannot meet. `ToolsLayer` and `IndexResource` capture the
platform services (`ToolServices`) when they build instead; they are fixed
for the server's lifetime.

One responsibility per file. `toolkit.ts` is the single place a tool's
`Tool.make` value and its handler meet, so a structural test can import the
served toolkit with no bin or platform dependency. `main.ts` is the only
place `process.env`/`process.cwd()` are read in this package --
`internal/projectRoot.ts` takes both as plain arguments so it stays pure
and testable; `version.ts` also reads `process.env.__PACKAGE_VERSION__`,
but that is a build-time constant `effected package build` replaces at compile
time, not a runtime environment read, the same distinction `@okfit/cli`'s
boundary-test allowlist comment draws for its own copy of that pattern.
This package has no boundary test of its own (no scanner, no
`boundaries.test.ts` under `packages/mcp/__test__`), so this rule lives
only in prose here and nothing enforces it. **Only `apply_migration_fixes`
writes**, and only the two safe fixes through the engine's `applyMigrationFixes`: the
engine re-checks each file with `escapesBundle` just before its atomic write, which
narrows the plan-to-write window to check-to-rename without closing it (upstream
spencerbeggs/effected#1452). Every other tool and resource only reads the bundle
and the config.

## Resources are static, not templated

`resources/conceptResource.ts` registers one literal `okf://concept/<id>`
resource per concept **loaded once when the server starts**, plus
`okf://index`. This amends the original template design: a URI template's
parametric segment cannot span the `/` every nested concept id contains, so
each concept gets its own fixed URI instead. Editing an already-listed
concept's file is picked up live, since `content` re-reads it from disk on
every call; a concept added or removed after boot is not reflected in
`resources/list` until the server restarts. Each read is confined at the moment
of reading (`@okfit/core`'s `readConfinedString`, with the platform services
captured at layer build, as `IndexResource` does): the file is opened, its
path resolved and the open file's identity compared with it, so a file, or a
directory above it, that links out of the bundle or dangles is refused with
`<path> links out of the bundle`. A link at the file itself is refused even
when it is swapped in during the read; a race through a directory above the file
can still win (spencerbeggs/okfit#524). A file that changed under the read is
answered `"<path>" changed while it was read; try again`, never labelled a link.
A hard link to a file under the root is read. The bundle root is
resolved wherever `okf/` points at each read, so a root replaced by a link
after boot is followed, and the tools and resources agree. A resource failure
is a JSON-RPC error, not `isError`, and its message names the bundle-relative
path. There is no completion,
since a fixed list needs none.

## Errors reach the wire as `isError`

Every tool declares `McpToolError` (`@effected/mcp-kit`'s `ToolRefusal`) as its
failure schema. Under `McpServer`'s `failureMode: "error"` (the only mode
this server uses), a declared failure collapses to
`{ isError: true, content: [{ type: "text", text: error.message }] }` --
`structuredContent` is never populated for a failure, and (since
effect@4.0.0-rc.116) no log line is emitted for it either; only an
internal failure is logged. A call site builds one with
`ToolRefusal.refuse(reason, remediation)`, which folds the remediation
into `message`; truncate any caller-supplied value in `reason` first with
`ToolFailure.truncate(value)`. There is no per-failure tag: the reason text
names the id, root or valid names the caller needs.

The one exception is an expected outcome, not a wrong call: an id that names
no concept. `get_concept` and `concept_neighbors` declare their `success` as
`ToolOutcome.envelope(found, [ConceptNotFound], { identifier:
"ConceptNotFound" })` (`schema/tools.ts`), spread `ToolOutcome.ok` into the
found struct, and run the engine lookup through `ToolOutcome.catchAsEnvelope`
(`internal/conceptNotFound.ts` builds the error fields), so the answer is
`isError` unset with `structuredContent.ok: false`. Use `ToolRefusal` for
anything the caller got wrong; use the envelope only for a domain outcome
the agent branches on.

## Crash guards

`main.ts` runs under `McpGuard.run` with `exitBeforeConnect` for both
`uncaughtException` and `unhandledRejection`: exit `1` until the server is
serving, then log to stderr and keep serving (every tool reloads from disk per call and the one write tool writes each file
atomically, so there is nothing to corrupt, and a dead
server deregisters all eight tools). `OKFIT_MCP_TEST_INJECT_CRASH=<load|connected>:<kind>`
feeds the guard's `injectCrash`; only `__test__/e2e/crash-guards.e2e.test.ts`
sets it.

## Strict input, every unknown key named at once

`server.ts` registers the toolkit through `@effected/mcp-kit`'s
`McpToolkit.layer`, not core's own `McpServer.toolkit` directly. Every
served tool's `inputSchema` is closed (`additionalProperties: false` at
every object node), and a call carrying an argument the schema does not
accept fails with one `InvalidParams` naming every unknown key at every
depth, plus the accepted params at that level — not just the first excess
key core's own `registerToolkit` would report on its own. `McpStdio.layer`
(the kit's replacement for hand-wiring `McpServer.layerStdio`) additionally
guards stdin: a line that is not JSON gets a JSON-RPC `-32700` reply and
the server keeps serving, and JSON that is not a JSON-RPC message (`null`,
a bare scalar, an object with neither `method` nor `id`) gets `-32600` and
the server keeps serving too. See [okfit's front ends build on
@effected/{engine,cli,mcp} rather than hand-rolled
equivalents](../../okf/decisions/effected-kit-adoption.md).

## Three protocol adapters, stateless first

`server.ts` declares `[McpProtocol.v2026_07_28, McpProtocol.v2025_11_25,
McpProtocol.v2025_06_18]` and exports `SERVER_INSTRUCTIONS`, surfaced in
both the `initialize` and `server/discover` results. `2026-07-28` is the
stateless adapter (no `initialize`, `_meta`-routed requests); the stateful
two stay because `initialize` only matches stateful adapters. Claude Code
opens with `initialize` by default and with `server/discover` under
`MCP_PROTOCOL_NEGOTIATION=auto`. `cacheHints` sets a one-hour private TTL on
`tools/list` only (the stateless adapter is the only one that carries it);
keep resources and discover unhinted. See
`okf/decisions/mcp-protocol-versions.md` for the rationale and
`__test__/protocol.test.ts` for the
revision × outcome matrix (invalid params is a JSON-RPC `-32602` on
`2025-06-18` and an `isError` result on the other two — the runtime's own
split, not a bug).

## Two test tiers

Classified by filename suffix, as the root `vitest.config.ts` already does:

- `.test.ts` — in-process against `Stdio.layerTest`, no child process;
  `__test__/utils/harness.ts` wraps `@effected/mcp-kit/testing`'s
  `McpHarness` rather than hand-porting the request/response plumbing.
- `.e2e.test.ts` — spawns the real built bin,
  `dist/prod/npm/pkg/bin/okfit-mcp.js` (under `e2e/utils/bins.ts`'s
  `TSX_IMPORT`, since its siblings load from source), through `@effected/mcp-kit/testing`'s
  `McpProcess` (`McpProcess.spawn`/`.readUntilResponse`), which replaced
  this package's own hand-rolled queue/stream reader
  (`__test__/e2e/utils/mcpProcess.ts`, deleted).

## Project root resolution

`internal/projectRoot.ts#resolveMcpProjectRoot` resolves once, at bin
startup: `OKFIT_PROJECT_DIR` → `CLAUDE_PROJECT_DIR` → `cwd`. Built on
`@effected/kit`'s `LaunchContext.projectDir` with an empty `argv` (this
server has no command parser); the plugin's `start-mcp.sh` loader forwards
`"$@"` with nothing in it. `LaunchContext.projectDir` also treats a value
still carrying a literal, unexpanded `${VAR}` placeholder as unusable --
protection the previous hand-rolled `??` chain did not have, against a
launch path that leaves `CLAUDE_PROJECT_DIR` unexpanded.

Tests live in `__test__/`, never in `src/`.
