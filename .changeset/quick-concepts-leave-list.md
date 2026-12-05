---
"@okfit/mcp": minor
---

## Features

* Concept resources follow the bundle in both directions. A concept deleted from the bundle now leaves `resources/list` and reads like a URI that was never registered, where before it stayed listed and answered "no readable concept file". A concept that returns is listed and readable again, and a renamed title updates its listed entry. The server announces `notifications/resources/list_changed` when the list changes.

## Maintenance

* Concept resources are held in the kit's `McpResourceSet`.
