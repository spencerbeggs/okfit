---
"@okfit/ai-plugins": minor
---

## Features

Part of [#443](https://github.com/spencerbeggs/okfit/issues/443); delivers [#445](https://github.com/spencerbeggs/okfit/issues/445) and [#447](https://github.com/spencerbeggs/okfit/issues/447).

* The session-start hook handles a project that declares a bundle set with no bundle of its own. It says so, and lists each bundle with its state, access and path, rather than naming a bundle root.
* The edit-time validate hook validates a file edited in any present bundle of a set, using the bundle list from `okfit context`, including a mounted bundle of a project that has a bundle of its own. A file outside every present bundle is still ignored.
* A file edited in a read-only bundle gets a note that the edit should not have been made in this repository.
* The session-start hook lists the declared checkouts with their state, access, path and purpose, within a 6,000-byte budget that cuts whole entries and says how many were left out, and tells the agent to treat a checkout it cannot see as read-only. It names the MCP tools to use, or the CLI commands where the MCP server cannot serve the project, and prefixes every line it prints from a bundle's own index so a bundle cannot forge the hook's own blocks.
