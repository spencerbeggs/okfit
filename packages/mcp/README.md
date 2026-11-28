# @okfit/mcp

Model Context Protocol server for [okfit](https://github.com/spencerbeggs/okfit). Gives agents structured access to an Open Knowledge Format bundle: concepts, types, tags, the link graph, and staleness.

> **Part of the okfit kit.** Most users want **[@okfit/plugin](https://www.npmjs.com/package/@okfit/plugin)**, which pulls this package in automatically and launches this server through the Claude Code plugin's `mcpServers.mcp` entry.

## What it is

`@okfit/mcp` speaks MCP over stdio for one OKF bundle. Six tools and every resource
are read-only; the seventh, `apply_migration_fixes`, writes the two safe OKF 0.3
migration fixes inside the bundle and never `generated.at`, `verified` or the
config. Each file is checked just before its atomic write; a link swapped in
between the check and the rename can still race.
`validate_bundle` spawns read-only `git log`/`git show` calls for one lint
(`generated-at-drift`), and only for a concept that records no
`x-okfit-integrity.generated.body` — a bundle stamped with digests needs no git at
all; a read is not a write. Seven
tools cover orientation, discovery, and validation; the bundle index plus
one resource per concept expose the bundle's own markdown to a client's
@-mention UI.

## Launching it

Most users never invoke this directly — the Claude Code plugin's
`bin/start-mcp.sh` loader resolves the project's own
`node_modules/.bin/okfit-mcp` and falls back to `npx --yes @okfit/mcp` when
it is not installed. To run it directly, the package's own bin is
`okfit-mcp`.

The server resolves its project root in this order:
`OKFIT_PROJECT_DIR` → `CLAUDE_PROJECT_DIR` → the process's current working
directory. No command-line flags are read. `OKFIT_PROJECT_DIR` selects
where the CLI's own config discovery *starts*, not the project root
outright — and under the CLI's per-directory resolver order an
ancestor's `.okfit.toml` never beats a nearer directory's `okfit.toml`
or `.config/okfit.toml`.

## Tools

| Tool | Returns |
| --- | --- |
| `describe_vocabulary` | The resolved project and bundle roots, active profile, agent actor, and the config's declared type and tag vocabulary. Call first, before filtering or writing anything. |
| `list_concepts` | Concept summaries (each with `tier`, `integrity` and `stale`), optionally filtered by an exact type, by tags that must all be present, by status, by `verified` (`true`: a human's verification is current; `false`: no current verification, OKF 0.3 §5.3), `drifted` and `stale` (with an optional `now` instant); pages with `limit`/`offset` and reports the total match count. |
| `get_concept` | One concept by id: its whole decoded frontmatter, the file's raw markdown text, its bundle-relative path, every outgoing link, and the trust signal: `tier`, `integrity`, `stale` and `drift` (reason and who edited it, or null). |
| `concept_neighbors` | A concept's graph neighbours — everything it links to and everything that links to it — each with its node kind and, for a concept target, its full summary. |
| `stale_report` | Every concept whose `stale_after` instant has passed, each with its summary and how many whole days past it, as of now or an explicit instant, plus a `drifted` array of concepts edited since a human verified them. |
| `validate_bundle` | The same conformance and lint report `okfit validate --format json` produces, unchanged. Its `engine_version` and `okf_version` match the CLI's over one bundle; `okfit_version` is this package's own version and `producer` is `@okfit/mcp`. Optional `target: "0.3"` adds the migration findings as `migrate` diagnostics (counted in `summary.migration_findings`, never in `exit_code`). Optional `documents: [{ path, text }]` validates unsaved text (bundle-relative paths, a new file only under an existing directory) without writing it. |
| `apply_migration_fixes` | Plans and writes the two safe fixes `okfit validate --target 0.3 --fix` makes (`target: "0.3"`; optional `files`, `only`, `dry_run`, default false). Returns `applied`, `refused` (with reasons, as data), `drifts` and `dry_run`. Call `validate_bundle` with `target` first, then this with `dry_run: true`. |

## Resources

- `okf://index` — the bundle's root `index.md`, re-read from disk on every
  call.
- `okf://concept/<id>` — one **static** resource per concept loaded when
  the server starts, one per concept in the bundle at that moment. Editing
  an already-listed concept's file is picked up live on every read, and
  every read is confined at the moment of reading (the file is opened, its
  path resolved and the open file's identity compared with it): a file, or
  a directory above it, that links out of the bundle (or dangles) is refused
  with `<path> links out of the bundle`, and a link at the file itself is
  refused even when it is swapped in during the read; a race through a
  directory above the file can still win (spencerbeggs/okfit#524). A file
  that was replaced under the read (an editor save landing mid-read) is
  answered `<path> changed while it was read; try again`, and a retry succeeds;
  a removed file answers `no readable concept file at <path>` (the bundle root is
  resolved wherever `okf/` points at each read, so a root replaced by a link
  after boot is followed, tools and resources alike); a
  concept added or removed after boot is not reflected in `resources/list`
  until the server restarts. There is no URI template and no completion —
  every concept resource is registered by its own literal URI. The listing
  is one entry per concept and uncursored, sized for bundles of the scale
  okfit targets today.

## Errors

An id that names no concept is not a failed call. `get_concept` and
`concept_neighbors` answer it with `structuredContent` `{ ok: false, error:
{ _tag: "QueryConceptNotFoundError", id, reason, message, remediation } }`
(`reason` is `empty-id` or `not-a-concept`), and a found result carries
`ok: true`.

Every other failing tool call reaches the client as `isError: true`, with
the remediation text folded directly into the message and no structured
error field. `McpToolError` is `@effected/mcp-kit`'s `ToolRefusal`: config
failures, an unreadable bundle root, an undeclared type or tag, and an
invalid argument all refuse with a message that names the problem and
what to do next.

## License

[MIT](LICENSE)
