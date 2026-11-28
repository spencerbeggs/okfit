---
"@okfit/ai-plugins": patch
---

## Documentation

* The `okf-upgrade` skill has a "Without a shell" path that uses the MCP tools (`validate_bundle` with `target`, then `apply_migration_fixes`, dry run first)
* The plugin's tool counts now read seven tools: six read-only, plus `apply_migration_fixes`
