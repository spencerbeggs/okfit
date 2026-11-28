---
"@okfit/engine": minor
---

## Features

* `BundleSession` takes an optional `migrationTarget`. While the loaded bundle reads as older than that version (a declared `okf_version` of 0.2 or earlier, or none), each revalidate adds the OKF 0.3 migration findings to its diagnostics, and `planMigration` plans the safe fixes over the open editor buffers without writing anything (#489)
* New `markdown-links-out` migration finding, for a Markdown file whose links leave the bundle
* New exported `MigrationWriteError`, which names the files already written when a migration write fails part-way; nothing is rolled back
* `MarkdownSources` gains `escaped`, the Markdown files that left the bundle through a link after the load; they are never read

## Bug Fixes

* Migration fixes read and write only inside the bundle: a path that leaves it through a link is refused, and the check runs again immediately before each write
* A refused write withholds the `okf_version` edit, so a bundle is never left declaring 0.3 with a root-only link still unfixed
* A fix refuses a file that changed on disk after it was planned (every edit carries the text it was planned against), so a concurrent save is not overwritten. A link swapped in between the last check and the rename can still race (effected#1452)
* `okfit mv` refuses when a file links out of the bundle
* An open editor buffer, a `validate --document` text or an MCP `documents` text that starts with a BOM is read as the same file on disk would be, so it decodes as a concept (#532)
