---
"@okfit/ai-plugins": minor
---

## Features

* The session-start orientation names the `list_bundles` MCP tool. In a project with no bundle of its own, it tells the agent to call `list_bundles` and pass `bundle` on later calls.
* The `okf-docs` and `okf-publisher` agents may call `list_bundles`.
* The `docs-render` and `okf-upgrade` skills may call `list_bundles`.

## Documentation

* The `okf-authoring` and `okf-context` skills and the plugin README no longer say the MCP server cannot serve a project with no bundle of its own.
