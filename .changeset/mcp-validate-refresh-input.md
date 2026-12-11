---
"@okfit/mcp": minor
---

## Features

* `validate_bundle` takes an optional `refresh` boolean, passed to the engine as a refresh request: every check that reads outside the bundle's own files runs again. The server keeps no result between calls, so each such check already runs on every call and the flag only records that it was asked for.
