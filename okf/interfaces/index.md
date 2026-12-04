# Interface

* [Agent plugin hooks contract](plugin-hooks-contract.md) - The four agent plugin hooks (SessionStart, PreToolUse, PostToolUse, Stop) and the settle monitor declared in pluginfinity.config.ts and generated per host, the access guard's request, verdict, message and fail-open paths, the Stop reminder's request, verdict and state, the monitor's polling, bounds and lines, their kill switches, and the CLI resolution order.
* [integrity frontmatter family](integrity-frontmatter.md) - The top-level x-okfit-integrity key okfit writes into a concept, its digest format, and how x-okfit-integrity.verified joins to a verified entry.
* [okfit CLI — validate, init, context, verify, query, sync, lint, graph, stale](cli-commands.md) - The okfit command line's subcommands, their flags, exit codes, and JSON envelopes.
* [okfit config file schema](okfit-config-schema.md) - The .config/okfit.toml schema, its discovery order, the local override file, the keys that describe a bundle set, and the defaults every key falls back to when unset.
* [okfit-mcp — MCP tool and resource contract](okfit-mcp.md) - The okfit-mcp server's seven read-only tools and one that writes the safe OKF migration fixes, each acting on one bundle of the project's set, its three resource kinds, the bundle refusals answered as data and the McpToolError union.
