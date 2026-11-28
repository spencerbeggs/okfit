---
"@okfit/engine": minor
---

## Features

* `BundleSession` takes an optional `migrationTarget`. While the loaded bundle reads as older than that version (a declared `okf_version` of 0.2 or earlier, or none), each revalidate adds the OKF 0.3 migration findings to its diagnostics, and `planMigration` plans the safe fixes over the open editor buffers without writing anything (#489)
* New `markdown-links-out` migration finding, for a Markdown file that itself became a symbolic link out of the bundle after the load, so its references are unchecked
* New exported `MigrationWriteError`, which names the files already written when a migration write fails part-way; nothing is rolled back
* `MarkdownSources` gains `escaped`, the Markdown files that left the bundle through a link after the load; they are never read

## Bug Fixes

* A migration fix never writes through a symbolic link, even one that stays inside the bundle: the file whose real path is not its bundle path is refused (as data, naming the file it points to) at plan time and again before the write, so a rewrite can no longer change what its target's links mean. The alias's unfixed reference still holds the version fix
* `planMigration` loads its bundle afresh through the overlay, so a root-only link typed into another open buffer after the last revalidate holds the version fix; it no longer needs a revalidate first
* Migration fixes read and write only inside the bundle: a path that leaves it through a link is refused, and the check runs again immediately before each write
* Each migration write is confined to the bundle root (`AtomicFile.write` with `confineTo`): a link at the file or at a directory below the root is refused as data, checked again before the temp file opens and just before the rename. A link swapped in between that last check and the rename call itself can still redirect the rename
* A refused write withholds the `okf_version` edit, so a bundle is never left declaring 0.3 with a root-only link still unfixed
* A fix refuses a file that changed on disk after it was planned (every edit carries the text it was planned against), so a concurrent save is not overwritten. A link swapped in between the last check and the rename can still race (effected#1452)
* `okfit mv` refuses when a file links out of the bundle
* An open editor buffer, a `validate --document` text or an MCP `documents` text that starts with a BOM is read as the same file on disk would be, so it decodes as a concept (#532)
